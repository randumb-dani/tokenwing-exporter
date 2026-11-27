import "./styles.css";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open, save } from "@tauri-apps/plugin-dialog";
import { CHAT_FORMATS, PRESETS, PRESET_TOPICS, presetText, type CustomChatFormat } from "./presets";

type ExportMode = "model" | "sidecar";
type MsgClass = "" | "ok" | "err" | "busy";
interface ModelInfo {
  arch: string;
  nExpert: number;
  nExpertUsed: number;
  moeLayers: number[];
  split: boolean;
  path: string;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const $all = <T extends HTMLElement>(sel: string): T[] => Array.from(document.querySelectorAll<T>(sel));
const input = (id: string) => $<HTMLInputElement | HTMLTextAreaElement>(id);
const getVal = (id: string) => input(id).value.trim();
const numVal = (id: string) => { const v = getVal(id); if (!v) return undefined; const n = Number(v); return Number.isFinite(n) ? n : undefined; };
const linesVal = (id: string) => getVal(id).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
const ggufFilter = () => [{ name: "GGUF", extensions: ["gguf"] }];
const jsonFilter = () => [{ name: "JSON", extensions: ["json"] }];

// --------------------------------------------------------- file/folder pickers
async function pickFileTo(targetId: string, saveMode = false, filters?: { name: string; extensions: string[] }[]) {
  try {
    const selected = saveMode
      ? await save({ filters: filters ?? [] })
      : await open({ multiple: false, directory: false, filters: filters ?? [] });
    if (typeof selected === "string") input(targetId).value = selected;
  } catch (e) {
    appendLog(`dialog error: ${String(e)}`, "err");
  }
}
async function pickDirTo(targetId: string) {
  try {
    const selected = await open({ multiple: false, directory: true });
    if (typeof selected === "string") input(targetId).value = selected;
  } catch (e) {
    appendLog(`dialog error: ${String(e)}`, "err");
  }
}

// --------------------------------------------------------- console: log, state, timer
function appendLog(line: string, level: "" | "err" | "ok" | "cmd" = "") {
  const log = $("log");
  const ts = new Date().toLocaleTimeString([], { hour12: false });
  const row = document.createElement("div");
  const t = document.createElement("span");
  t.className = "t";
  t.textContent = `[${ts}] `;
  const body = document.createElement("span");
  if (level) body.className = `line-${level}`;
  body.textContent = line;
  row.append(t, body);
  log.appendChild(row);
  log.scrollTop = log.scrollHeight;
}

function setConsoleState(cls: MsgClass, text: string) {
  const pill = $("status");
  pill.classList.remove("ok", "err", "busy");
  if (cls) pill.classList.add(cls);
  $("statusText").textContent = text;
}

let taskStart = 0;
let timerId: number | undefined;
function startTimer() {
  taskStart = Date.now();
  if (timerId !== undefined) clearInterval(timerId);
  timerId = window.setInterval(() => {
    const s = Math.floor((Date.now() - taskStart) / 1000);
    $("elapsed").textContent = `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  }, 500);
}
function stopTimer() {
  if (timerId !== undefined) { clearInterval(timerId); timerId = undefined; }
  $("elapsed").textContent = "";
}

let currentTask = "";
let currentMsgId = "";
let taskWaiter: ((ok: boolean) => void) | null = null;
let lastTracePrefix = "";

function runStart(task: string, msgId: string) {
  currentTask = task;
  currentMsgId = msgId;
  $("taskLabel").textContent = task;
  setConsoleState("busy", "running");
  $("app").classList.add("busy");
  $all<HTMLButtonElement>(".btn-run").forEach((b) => (b.disabled = true));
  $<HTMLButtonElement>("cancelBtn").disabled = false;
  startTimer();
}
function runEnd(cls: "ok" | "err") {
  if (currentMsgId) {
    const msg = $(currentMsgId);
    if (!(cls === "err" && msg.classList.contains("err")))
      setRunMsg(currentMsgId, cls === "ok" ? "Done" : "Failed — see console", cls);
  }
  currentTask = "";
  currentMsgId = "";
  $("taskLabel").textContent = "";
  setConsoleState(cls, cls === "ok" ? "done" : "error");
  $("app").classList.remove("busy");
  $all<HTMLButtonElement>(".btn-run").forEach((b) => (b.disabled = false));
  $<HTMLButtonElement>("cancelBtn").disabled = true;
  stopTimer();
  refreshValidation();
}

function setRunMsg(id: string, text: string, cls: MsgClass = "") {
  const el = $(id);
  el.classList.remove("ok", "err", "busy");
  if (cls) el.classList.add(cls);
  el.textContent = text;
}

function toast(text: string, cls: "" | "ok" | "err" = "") {
  const el = $("toastRoot");
  el.classList.remove("ok", "err");
  if (cls) el.classList.add(cls);
  el.textContent = text;
  el.classList.add("show");
  setTimeout(() => el.classList.remove("show"), 2600);
}

// --------------------------------------------------------- live validation
type PaneCheck = { btn: string; msg: string; check: () => string };
const paneChecks: PaneCheck[] = [
  { btn: "runOptimize", msg: "optStatus", check: () => {
    if (!getVal("optSource")) return "Pick a source GGUF first";
    if ($<HTMLInputElement>("optSkipExport").checked && !getVal("optExistingTw") && !/\.tokenwing\.gguf$/i.test(getVal("optSource")))
      return "Set the existing TokenWing file, or clear 'Skip export'";
    const ctx = numVal("optCtx");
    if (ctx !== undefined && ctx < 128) return "Context length must be at least 128";
    return "";
  } },
  { btn: "runExport", msg: "exportStatus", check: () => {
    if (!getVal("sourceGguf")) return "Pick a source .gguf file first";
    const sp = splitInfo(getVal("sourceGguf"));
    if (sp && sp.no !== 1) return "Pick shard 1 (-00001-of-…) — it holds the routed experts";
    if (mode() === "model") {
      if (!getVal("outModel")) return "Output model file is required";
      if (sp && !getVal("outModel").toLowerCase().endsWith(splitSuffix(sp).toLowerCase()))
        return `Split output must end in ${splitSuffix(sp)}`;
    }
    if (mode() === "sidecar" && !getVal("outSidecar")) return "Output base path is required";
    return "";
  } },
  { btn: "runTrace", msg: "traceStatus", check: () => {
    if (!getVal("traceModel")) return "Model GGUF is required";
    if (!getVal("traceOut")) return "Recordings prefix is required";
    if (!getVal("tracePromptFile") && !getVal("tracePromptText")) return "Set a prompt file or an inline prompt";
    return "";
  } },
  { btn: "runVram", msg: "vramStatus", check: () => {
    if (!getVal("vramOut")) return "Output JSON is required";
    if (!linesVal("vramRecs").length) return "Add at least one recording prefix";
    return "";
  } },
  { btn: "runUsage", msg: "usageStatus", check: () => {
    if (!getVal("usageOut")) return "Output JSON is required";
    if (!linesVal("usageRecs").length) return "Add at least one recording prefix";
    return "";
  } },
  { btn: "runLayer", msg: "layerStatus", check: () => {
    if (!getVal("layerArch")) return "Architecture is required";
    if (!getVal("layerOut")) return "Output JSON is required";
    if (!getVal("layerOrderText").split(/[\s,]+/).filter(Boolean).length) return "Add at least one layer index";
    return "";
  } },
  { btn: "runCorrection", msg: "correctionStatus", check: () => {
    const action = ($<HTMLSelectElement>("corrAction")).value;
    if (action === "make" && (!getVal("corrModel") || !getVal("corrTrain") || !getVal("corrKinds") || !getVal("corrOut")))
      return "Make needs model, train list, kinds and output";
    return "";
  } },
];

function refreshValidation() {
  if ($("app").classList.contains("busy")) return;
  for (const c of paneChecks) {
    const reason = c.check();
    $<HTMLButtonElement>(c.btn).disabled = !!reason;
    const msg = $(c.msg);
    const isHint = !msg.classList.contains("ok") && !msg.classList.contains("err") && !msg.classList.contains("busy");
    if (reason) setRunMsg(c.msg, reason, "");
    else if (isHint) setRunMsg(c.msg, "", "");
  }
}

// --------------------------------------------------------- field persistence
const SKIP_PERSIST = new Set(["presetTopic", "presetPick"]);
function persistableFields() {
  return $all<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
    "main input:not([type=radio]), main textarea, main select, #settingsDrawer input, #settingsDrawer select",
  ).filter((el) => el.id && !SKIP_PERSIST.has(el.id));
}
function saveFields() {
  const map: Record<string, string> = {};
  for (const el of persistableFields()) {
    if (el instanceof HTMLInputElement && el.type === "checkbox") map[el.id] = el.checked ? "1" : "0";
    else map[el.id] = el.value;
  }
  map["exportMode"] = mode();
  localStorage.setItem("exporterFields", JSON.stringify(map));
}
function restoreFields() {
  let map: Record<string, string>;
  try { map = JSON.parse(localStorage.getItem("exporterFields") || "{}"); } catch { return; }
  for (const el of persistableFields()) {
    const v = map[el.id];
    if (v === undefined) continue;
    if (el instanceof HTMLInputElement && el.type === "checkbox") el.checked = v === "1";
    else el.value = v;
  }
  if (map.exportMode) {
    const radio = document.querySelector<HTMLInputElement>(`input[name="exportMode"][value="${map.exportMode}"]`);
    if (radio) radio.checked = true;
  }
}

// --------------------------------------------------------- split GGUF helpers
// A split GGUF is named NAME-00001-of-0000N.gguf ... NAME-0000N-of-0000N.gguf.
// make_model_file.py converts file 1 (where the routed experts live) and links
// the other shards next to the output, whose name must keep the same suffix.
const SHARD_RE = /^(.+)-(\d{5})-of-(\d{5})\.gguf$/i;
function splitInfo(path: string) {
  const m = SHARD_RE.exec(baseName(path));
  return m ? { base: m[1], no: Number(m[2]), count: Number(m[3]) } : null;
}
const splitSuffix = (info: { count: number }) => `-00001-of-${String(info.count).padStart(5, "0")}.gguf`;

// --------------------------------------------------------- output path suggestions
function suggestOutputs() {
  const src = getVal("sourceGguf");
  if (!src) return;
  const sp = splitInfo(src);
  const base = src.replace(/\.gguf$/i, "");
  const stem = sp ? src.replace(SHARD_RE, "$1") : base;
  if (!getVal("outModel")) {
    input("outModel").value = sp ? `${stem}.tokenwing${splitSuffix(sp)}`
                                 : `${base}.tokenwing.gguf`;
  }
  if (!getVal("outSidecar")) input("outSidecar").value = `${stem}.experts`;
}

// --------------------------------------------------------- trace → artifacts link
function addRecordingToPanes(prefix: string) {
  let added = false;
  for (const id of ["vramRecs", "usageRecs"]) {
    const el = input(id);
    const lines = el.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (!lines.includes(prefix)) {
      el.value = [...lines, prefix].join("\n") + "\n";
      added = true;
    }
  }
  if (added) {
    appendLog(`added ${prefix} to VRAM list and usage seed inputs`, "cmd");
    refreshValidation();
  }
}

// --------------------------------------------------------- tabs
function switchTab(tab: string) {
  $all<HTMLButtonElement>("#nav [data-tab]").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  $all<HTMLElement>("main .pane").forEach((p) => p.classList.toggle("active", p.id === `pane-${tab}`));
  localStorage.setItem("exporterLastTab", tab);
}

// --------------------------------------------------------- settings
function openSettings() { $("settingsDrawer").classList.add("show"); $("settingsOverlay").classList.add("show"); }
function closeSettings() { $("settingsDrawer").classList.remove("show"); $("settingsOverlay").classList.remove("show"); }

// --------------------------------------------------------- repo chip
function updateRepoChip(state: "ok" | "scan" | "err", text: string) {
  const chip = $("repoChip");
  chip.classList.remove("ok", "err");
  if (state === "ok") chip.classList.add("ok");
  if (state === "err") chip.classList.add("err");
  $("repoChipText").textContent = text;
  chip.title = text;
}
async function detectRepoRoot() {
  try {
    const root = await invoke<string | null>("detect_repo_root");
    if (root && !getVal("repoRoot")) input("repoRoot").value = root;
    const shown = getVal("repoRoot") || root || "";
    if (shown) updateRepoChip("ok", shown.split(/[\\/]/).pop() || shown);
    else updateRepoChip("err", "repo not found");
  } catch {
    updateRepoChip("err", "repo not found");
  }
}

// --------------------------------------------------------- export
const mode = () => (document.querySelector('input[name="exportMode"]:checked') as HTMLInputElement).value as ExportMode;
function updateExportMode() {
  $("export-model-opts").classList.toggle("hidden", mode() !== "model");
  $("export-sidecar-opts").classList.toggle("hidden", mode() !== "sidecar");
}

async function startExport() {
  const m = mode();
  const req: Record<string, unknown> = {
    repoRoot: getVal("repoRoot"), sourceGguf: getVal("sourceGguf"),
    pythonExe: getVal("pythonExe") || "python", mode: m,
  };
  if (!req.sourceGguf) { setRunMsg("exportStatus", "Pick a source .gguf file first", "err"); return; }
  if (m === "model") {
    if (!getVal("outModel")) { setRunMsg("exportStatus", "Output model file is required", "err"); return; }
    req.outModel = getVal("outModel");
    req.correction = getVal("correction");
    req.vramList = getVal("vramListFile");
    req.usageSeed = getVal("usageSeedFile");
    req.layerOrder = getVal("layerOrderFile");
    req.noCheck = ($<HTMLInputElement>("noCheck")).checked;
  } else {
    if (!getVal("outSidecar")) { setRunMsg("exportStatus", "Output base path is required", "err"); return; }
    req.outSidecar = getVal("outSidecar");
  }
  setRunMsg("exportStatus", "", "");
  runStart(`export (${m})`, "exportStatus");
  try { await invoke("run_export", { req }); } catch (e) {
    appendLog(`invoke error: ${String(e)}`, "err");
    setRunMsg("exportStatus", "Failed to start", "err");
    runEnd("err");
  }
}

// --------------------------------------------------------- trace
async function startTrace() {
  const req = {
    repoRoot: getVal("repoRoot"), traceBin: getVal("traceBin") || undefined,
    model: getVal("traceModel"), outPrefix: getVal("traceOut"),
    promptFile: getVal("tracePromptFile") || undefined, promptText: getVal("tracePromptText") || undefined,
    nTokens: numVal("traceN"), ctx: numVal("traceCtx"), batch: numVal("traceBatch"),
    moeStream: getVal("traceMoeStream") || undefined, extraArgs: getVal("traceExtra") || undefined,
  };
  if (!req.model) { setRunMsg("traceStatus", "Model GGUF is required", "err"); return; }
  if (!req.outPrefix) { setRunMsg("traceStatus", "Recordings prefix is required", "err"); return; }
  setRunMsg("traceStatus", "", "");
  lastTracePrefix = req.outPrefix;
  runStart("trace", "traceStatus");
  try { await invoke("run_trace", { req }); } catch (e) {
    appendLog(`invoke error: ${String(e)}`, "err");
    setRunMsg("traceStatus", "Failed to start", "err");
    runEnd("err");
  }
}

async function startBatch() {
  const topic = $<HTMLSelectElement>("presetTopic").value;
  const list = PRESETS.filter((p) => topic === "all" || p.topic === topic);
  const model = getVal("traceModel");
  const base = getVal("traceOut");
  if (!model) { setRunMsg("traceStatus", "Model GGUF is required for batch", "err"); return; }
  if (!base) { setRunMsg("traceStatus", "Recordings prefix is required for batch", "err"); return; }
  setRunMsg("traceStatus", "", "");
  runStart(`batch (${list.length} presets)`, "traceStatus");
  let failed = false;
  for (let i = 0; i < list.length; i++) {
    const prefix = `${base}-p${String(i + 1).padStart(2, "0")}`;
    setRunMsg("traceStatus", `batch ${i + 1}/${list.length}: ${list[i].title}`, "busy");
    appendLog(`--- batch ${i + 1}/${list.length}: ${list[i].title} -> ${prefix} ---`, "cmd");
    const ok = await runAndWait("run_trace", {
      repoRoot: getVal("repoRoot"), traceBin: getVal("traceBin") || undefined,
      model, outPrefix: prefix, promptText: presetText(list[i], chatFormat(), customFormats),
      nTokens: numVal("traceN"), ctx: numVal("traceCtx"), batch: numVal("traceBatch"),
      moeStream: getVal("traceMoeStream") || undefined, extraArgs: getVal("traceExtra") || undefined,
    });
    if (ok) addRecordingToPanes(prefix);
    else { failed = true; break; }
  }
  taskWaiter = null;
  if (failed) { runEnd("err"); toast("Batch stopped — see console", "err"); }
  else { runEnd("ok"); toast(`Batch done (${list.length} recordings)`, "ok"); }
}

// wait for the next task-done / task-error event from a backend run command
async function runAndWait(command: string, req: Record<string, unknown>): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    taskWaiter = resolve;
    invoke(command, { req }).catch((e) => {
      appendLog(`invoke error: ${String(e)}`, "err");
      taskWaiter = null;
      resolve(false);
    });
  });
}

// --------------------------------------------------------- preset corpus
function fillTopics(sel: HTMLSelectElement) {
  sel.innerHTML = "";
  const all = document.createElement("option");
  all.value = "all";
  all.textContent = "All topics";
  sel.appendChild(all);
  for (const t of PRESET_TOPICS) {
    const o = document.createElement("option");
    o.value = t;
    o.textContent = t;
    sel.appendChild(o);
  }
}
function fillPresetTopics() {
  fillTopics($<HTMLSelectElement>("presetTopic"));
  fillTopics($<HTMLSelectElement>("optTopic"));
}
const CUSTOM_KEY = "exporterCustomChatFormats";
let customFormats: CustomChatFormat[] = [];

function loadCustomFormats() {
  try {
    const v = JSON.parse(localStorage.getItem(CUSTOM_KEY) || "[]");
    customFormats = Array.isArray(v)
      ? v.filter((f) => f && typeof f.name === "string" && typeof f.template === "string")
      : [];
  } catch { customFormats = []; }
}
function saveCustomFormats() { localStorage.setItem(CUSTOM_KEY, JSON.stringify(customFormats)); }

function refreshFormatOptions(keep?: string) {
  const selected = keep ?? chatFormat();
  const names = [...CHAT_FORMATS, ...customFormats.map((f) => f.name)];
  for (const id of ["presetFormat", "optChatFormat"]) {
    const sel = $<HTMLSelectElement>(id);
    sel.innerHTML = "";
    for (const name of names) {
      const o = document.createElement("option");
      o.value = name;
      o.textContent = name;
      sel.appendChild(o);
    }
    sel.value = names.includes(selected) ? selected : (names[0] ?? "");
  }
}
function renderCustomEditor() {
  const box = $("customFormats");
  box.innerHTML = "";
  customFormats.forEach((f, i) => {
    const row = document.createElement("div");
    row.className = "cf-row";
    const name = document.createElement("input");
    name.type = "text";
    name.value = f.name;
    name.placeholder = "Format name";
    name.addEventListener("input", () => {
      const was = customFormats[i].name;
      const keep = $<HTMLSelectElement>("presetFormat").value === was ? name.value : undefined;
      customFormats[i].name = name.value;
      saveCustomFormats();
      refreshFormatOptions(keep);
    });
    const tmpl = document.createElement("textarea");
    tmpl.rows = 5;
    tmpl.value = f.template;
    tmpl.placeholder = "[SYSTEM]…[/SYSTEM]\n[USER]…[/USER]\n[ASSISTANT]…[/ASSISTANT]\n[GEN]…[/GEN]";
    tmpl.spellcheck = false;
    tmpl.addEventListener("input", () => { customFormats[i].template = tmpl.value; saveCustomFormats(); });
    const del = document.createElement("button");
    del.className = "btn-ghost tiny";
    del.type = "button";
    del.textContent = "Remove";
    del.addEventListener("click", () => {
      customFormats.splice(i, 1);
      saveCustomFormats();
      renderCustomEditor();
      refreshFormatOptions();
    });
    row.append(name, tmpl, del);
    box.appendChild(row);
  });
}
function fillFormats() { refreshFormatOptions(); }
const chatFormat = () => $<HTMLSelectElement>("presetFormat").value || CHAT_FORMATS[0];
function syncFormat(source: string) {
  const v = $<HTMLSelectElement>(source).value;
  $<HTMLSelectElement>("presetFormat").value = v;
  $<HTMLSelectElement>("optChatFormat").value = v;
  const pick = $<HTMLSelectElement>("presetPick");
  if (pick.value) insertPreset();
}
function fillPresetList() {
  const topic = $<HTMLSelectElement>("presetTopic").value;
  const pick = $<HTMLSelectElement>("presetPick");
  pick.innerHTML = "";
  const blank = document.createElement("option");
  blank.value = "";
  blank.textContent = "— pick a preset —";
  pick.appendChild(blank);
  PRESETS.forEach((p, i) => {
    if (topic === "all" || p.topic === topic) {
      const o = document.createElement("option");
      o.value = String(i);
      o.textContent = p.title;
      pick.appendChild(o);
    }
  });
}
function insertPreset() {
  const idx = Number($<HTMLSelectElement>("presetPick").value);
  if (!Number.isInteger(idx) || !PRESETS[idx]) return;
  const p = PRESETS[idx];
  input("tracePromptText").value = presetText(p, chatFormat(), customFormats);
  $("presetHint").textContent = `Inserted "${p.title}" (${p.topic}) in ${chatFormat()} format — edit freely.`;
}

// --------------------------------------------------------- full optimization pipeline
type PromptItem = { name: string; text: string; kind: string };

function pathJoin(dir: string, name: string) {
  return `${dir.replace(/[\\/]+$/, "")}\\${name}`;
}
function baseName(path: string) {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;
}
function optPaths() {
  const src = getVal("optSource");
  const dir = getVal("optOutDir") || src.replace(/[\\/][^\\/]*$/, "");
  const file = baseName(src);
  const sp = splitInfo(src);
  const stem = sp ? sp.base : file.replace(/\.gguf$/i, "");
  const isTw = /\.tokenwing/i.test(stem);
  const base = stem.replace(/\.tokenwing$/i, "");
  // A split TokenWing file keeps its -00001-of-N suffix; the artifacts sit beside it.
  const twName = sp ? `${base}.tokenwing${splitSuffix(sp)}` : `${base}.tokenwing.gguf`;
  return {
    src, dir, base, isTw,
    model: isTw ? src : pathJoin(dir, twName),
    vram: pathJoin(dir, `${base}.vram-experts.json`),
    usage: pathJoin(dir, `${base}.usage-seed.json`),
    layer: pathJoin(dir, `${base}.layer-order.json`),
    final: pathJoin(dir, `${base}.tokenwing+artifacts.gguf`),
    script: pathJoin(dir, "run-optimized.cmd"),
    recDir: pathJoin(dir, "recordings"),
    train: pathJoin(dir, "correction-train.txt"),
    kinds: pathJoin(dir, "correction-kinds.json"),
    correction: pathJoin(dir, `${base}.correction.bin`),
  };
}
function kindForTopic(topic: string): string {
  if (topic === "Math & logic") return "math";
  if (topic === "Code") return "code";
  if (topic === "Structured") return "json";
  if (topic === "Creative") return "story";
  return "chat";
}
function kindForFile(name: string): string {
  const n = name.toLowerCase();
  if (/math|calc|arith|logic|puzzle/.test(n)) return "math";
  if (/code|prog|python|rust|cpp|js|sql|regex/.test(n)) return "code";
  if (/json|table|schema|struct|yaml|csv/.test(n)) return "json";
  if (/story|poem|creative|haiku|fiction/.test(n)) return "story";
  return "chat";
}
async function collectPromptItems(): Promise<PromptItem[]> {
  const source = $<HTMLSelectElement>("optPromptSource").value;
  const limit = Math.max(1, numVal("optCount") ?? 24);
  if (source === "folder") {
    const dir = getVal("optPromptDir");
    if (!dir) return [];
    const files = await invoke<string[]>("list_files", { targetId: dir, count: 300, filter: false });
    const txt = (Array.isArray(files) ? files : []).filter((f) => /\.txt$/i.test(f)).sort().slice(0, limit);
    const out: PromptItem[] = [];
    for (const f of txt) {
      try {
        const text = (await invoke<string>("read_text_file", { path: f })).trim();
        if (text) out.push({ name: baseName(f).replace(/\.txt$/i, ""), text, kind: kindForFile(f) });
      } catch (e) { appendLog(`prompt read failed: ${String(e)}`, "err"); }
    }
    return out;
  }
  const topic = $<HTMLSelectElement>("optTopic").value;
  const fmt = $<HTMLSelectElement>("optChatFormat").value;
  return PRESETS.filter((p) => topic === "all" || p.topic === topic)
    .slice(0, limit)
    .map((p, i) => ({ name: `p${String(i + 1).padStart(2, "0")}`, text: presetText(p, fmt, customFormats), kind: kindForTopic(p.topic) }));
}
async function inspectSelected(): Promise<ModelInfo | null> {
  const p = optPaths();
  if (!p.src) { setRunMsg("optStatus", "Pick a source GGUF first", "err"); return null; }
  try {
    const info = await invoke<ModelInfo>("inspect_model", {
      model: p.src, repoRoot: getVal("repoRoot") || null, pythonExe: getVal("pythonExe") || "python",
    });
    $("optInfo").textContent = `Model: ${info.arch} · ${info.moeLayers.length} MoE layers · ${info.nExpert} experts/layer (${info.nExpertUsed} used per token)${info.split ? " · split" : ""}`;
    return info;
  } catch (e) {
    $("optInfo").textContent = `Inspect failed: ${String(e).replace(/^Error:\s*/, "")}`;
    return null;
  }
}

interface OptPlan {
  p: ReturnType<typeof optPaths>;
  info: ModelInfo;
  prompts: PromptItem[];
  external: boolean;
  exportSource: string;
  workModel: string;
  vramPath: string;
  usagePath: string;
  layerPath: string;
  correctionPath: string;
  runModel: string;
  server: string;
  cmd: string;
}

let lastOutputDir = "";

function runCommandLine(plan: OptPlan, withCorrection: boolean): string {
  const vramFlag = plan.external ? `--moe-stream-vram-experts-file "${plan.vramPath}"` : "--moe-stream-vram-experts-file model";
  const corrFlag = withCorrection ? ` ${plan.external ? `--moe-stream-correction "${plan.correctionPath}"` : "--moe-stream-correction model"} --moe-stream-pred-shared 1` : "";
  // A model with a huge default context (e.g. DeepSeek-V4.1's 1M) OOMs on a
  // 16 GB card when -c is omitted, so emit a safe default. A launcher can still
  // override it; typing a value here takes precedence.
  const ctx = numVal("optCtx") || 4096;
  const ctxFlag = ` -c ${ctx}`;
  return `${plan.server} -m "${plan.runModel}" --moe-stream model ${vramFlag} --moe-stream-vram-experts 8 --moe-stream-idle-load 1 --moe-stream-gpu-layers-mode hot${ctxFlag}${corrFlag}`;
}

async function planOptimize(): Promise<OptPlan | null> {
  const p = optPaths();
  if (!p.src) { setRunMsg("optStatus", "Pick a source GGUF first", "err"); return null; }
  if ($<HTMLSelectElement>("optPromptSource").value === "folder" && !getVal("optPromptDir")) {
    setRunMsg("optStatus", "Prompt folder is required", "err"); return null;
  }
  const info = await inspectSelected();
  if (!info) return null;
  const prompts = await collectPromptItems();
  if (!prompts.length) { setRunMsg("optStatus", "No prompts found", "err"); return null; }
  // An empty rendered prompt makes llama-moe-trace refuse every trace. Catch it
  // before starting the pipeline, with a hint about custom-template syntax.
  if (prompts.some((p) => !p.text.trim())) {
    const fmt = $<HTMLSelectElement>("optChatFormat").value;
    setRunMsg("optStatus", `Chat format '${fmt}' produced empty prompts — for a custom format use [USER] and [GEN] blocks, or pick a built-in format`, "err");
    return null;
  }
  // "Skip export" forces the pipeline to use an existing TokenWing file: no base
  // export and no re-export. Otherwise a TokenWing source (or a newer sibling)
  // already avoids both exports on its own.
  const skipExport = $<HTMLInputElement>("optSkipExport").checked;
  let external = p.isTw || skipExport;
  let workModel = p.model;
  if (!external) {
    const existing = await invoke<string | null>("find_existing_tokenwing", { source: p.src }).catch(() => null);
    if (existing) { external = true; workModel = existing; }
  }
  if (skipExport) {
    const picked = getVal("optExistingTw") || await invoke<string | null>("find_existing_tokenwing", { source: p.src }).catch(() => null);
    if (picked) workModel = picked;
  }
  const serverBin = await invoke<string | null>("find_server_bin", { repoRoot: getVal("repoRoot") || null }).catch(() => null);
  return {
    p, info, prompts, external, exportSource: p.src, workModel,
    vramPath: external ? `${workModel}.vram-experts.json` : p.vram,
    usagePath: external ? `${workModel}.usage-seed.json` : p.usage,
    layerPath: external ? `${workModel}.layer-order.json` : p.layer,
    correctionPath: external ? `${workModel}.correction.bin` : p.correction,
    runModel: external ? workModel : p.final,
    server: serverBin ? `"${serverBin}"` : "llama-server",
    cmd: "",
  };
}

async function previewOptimizePlan() {
  const plan = await planOptimize().catch((e) => {
    appendLog(`plan preview failed: ${String(e)}`, "err");
    return null;
  });
  if (!plan) return;
  lastOutputDir = plan.p.dir;
  $<HTMLButtonElement>("revealOutput").disabled = false;
  const pre = $("optPlan");
  pre.hidden = false;
  const resume = $<HTMLInputElement>("optResume").checked;
  pre.textContent = [
    `Source:     ${plan.p.src}`,
    `Model used: ${plan.workModel}`,
    `Mode:       ${plan.external ? "external artifacts — no export runs" : "export base, then re-export with artifacts"}${plan.external && $<HTMLInputElement>("optSkipExport").checked ? " (export skipped by option)" : ""}`,
    `Chat format:${$<HTMLSelectElement>("optChatFormat").value}`,
    `Context:    ${numVal("optCtx") || 4096}${numVal("optCtx") ? "" : " (safe default)"}`,
    `Prompts:    ${plan.prompts.length} — ${plan.prompts.slice(0, 3).map((x) => x.name).join(", ")}${plan.prompts.length > 3 ? ", …" : ""}`,
    `Recordings: ${pathJoin(plan.p.recDir, "<name>.bin / .json")}`,
    `Resume:     ${resume ? "on — skip prompts with an existing recording" : "off"}`,
    `VRAM list:  ${plan.vramPath}`,
    `Usage seed: ${plan.usagePath}`,
    `Layer order:${plan.layerPath}`,
    `Script:     ${plan.p.script}`,
    `Run:        ${runCommandLine(plan, $<HTMLInputElement>("optCorrection").checked)}`,
  ].join("\n");
}

async function startOptimize() {
  const p = optPaths();
  if (!p.src) { setRunMsg("optStatus", "Pick a source GGUF first", "err"); return; }
  setRunMsg("optStatus", "", "");
  runStart("optimize pipeline", "optStatus");
  appendLog(`--- optimize: ${p.src} ---`, "cmd");
  const withCorrection = $<HTMLInputElement>("optCorrection").checked;
  try {
    const plan = await planOptimize();
    if (!plan) { runEnd("err"); return; }
    const { info, prompts, external, workModel, vramPath, usagePath, layerPath, correctionPath, runModel } = plan;
    if (external) {
      if (p.isTw) appendLog("TokenWing source: no export — artifacts will be written beside the model and referenced by the run script", "cmd");
      else appendLog(`reusing existing TokenWing file: ${workModel} (newer than the source GGUF)`, "cmd");
    }
    appendLog(`model: ${info.arch}, ${info.moeLayers.length} MoE layers, ${info.nExpert} experts; prompts: ${prompts.length}`, "cmd");
    lastOutputDir = p.dir;
    const common = { repoRoot: getVal("repoRoot"), pythonExe: getVal("pythonExe") || "python" };
    const exportReq = (outModel: string, extras: Record<string, unknown> = {}) => ({ ...common, sourceGguf: plan.exportSource, mode: "model", outModel, ...extras });
    const prefixes: string[] = [];
    const kindMap: Record<string, string> = {};
    type Step = { label: string; run: () => Promise<boolean> };
    const steps: Step[] = [];

    if (!external) steps.push({
      label: `export base ${baseName(workModel)}`,
      run: () => runAndWait("run_export", exportReq(workModel)),
    });
    steps.push({
      label: `trace ${prompts.length} prompts`,
      run: async () => {
        const resume = $<HTMLInputElement>("optResume").checked;
        const existing = resume
          ? await invoke<string[]>("list_files", { targetId: p.recDir, count: 1000, filter: false }).catch(() => [] as string[])
          : [];
        for (let i = 0; i < prompts.length; i++) {
          const item = prompts[i];
          const prefix = pathJoin(p.recDir, item.name);
          // A plain recording cannot be reused for correction training: it has no
          // .rec directory (router logits / guess inputs). Re-trace it when the
          // special data is missing, even if Resume is on.
          const hasPlain = existing.includes(`${prefix}.bin`) && existing.includes(`${prefix}.json`);
          let canResume = resume && hasPlain;
          if (canResume && withCorrection) {
            const recFiles = await invoke<string[]>("list_files", { targetId: `${prefix}.rec`, count: 8, filter: false }).catch(() => [] as string[]);
            canResume = recFiles.some((f) => /meta\.json$/i.test(f));
          }
          if (canResume) {
            appendLog(`resume: ${item.name} already recorded${withCorrection ? " with correction data" : ""}, skipping`, "cmd");
            prefixes.push(prefix);
            continue;
          }
          setRunMsg("optStatus", `trace ${i + 1}/${prompts.length}: ${item.name}`, "busy");
          appendLog(`--- optimize trace ${i + 1}/${prompts.length}: ${item.name} ---`, "cmd");
          const req: Record<string, unknown> = {
            repoRoot: getVal("repoRoot"), traceBin: getVal("traceBin") || undefined,
            model: workModel, outPrefix: prefix, promptText: item.text,
            nTokens: numVal("traceN") || 512, ctx: numVal("traceCtx") || 4096, batch: numVal("traceBatch") || 512,
            moeStream: "model", extraArgs: getVal("traceExtra") || "--no-warmup",
          };
          if (withCorrection) {
            const recDir = `"${prefix}.rec"`;
            req.extraArgs = `${req.extraArgs} --moe-stream-record ${recDir} --moe-stream-pred-input ${recDir}.pi --moe-stream-pred-input-every 1`;
            req.recordCorrection = true;
            kindMap[`${item.name}.rec`] = item.kind;
          }
          if (!(await runAndWait("run_trace", req))) return false;
          prefixes.push(prefix);
          addRecordingToPanes(prefix);
        }
        return true;
      },
    });
    steps.push({ label: "VRAM expert list", run: () => runAndWait("run_vram_list", { ...common, outPath: vramPath, recordings: prefixes, top: info.nExpert }) });
    steps.push({ label: "usage seed", run: () => runAndWait("run_usage_seed", { ...common, outPath: usagePath, recordings: prefixes }) });
    steps.push({ label: "layer order", run: () => runAndWait("run_layer_order", { outPath: layerPath, arch: info.arch, order: info.moeLayers }) });
    if (withCorrection) {
      steps.push({
        label: "train correction",
        run: async () => {
          try {
            await invoke("write_text_file", { path: p.train, text: prefixes.map((x) => `${x}.rec`).join("\n") + "\n" });
            await invoke("write_text_file", { path: p.kinds, text: JSON.stringify(kindMap, null, 2) + "\n" });
          } catch (e) { appendLog(`correction inputs failed: ${String(e)}`, "err"); return false; }
          return await runAndWait("run_correction", {
            ...common, action: "make", model: workModel, train: p.train, kinds: p.kinds, out: correctionPath, work: pathJoin(p.dir, "correction-work"),
          });
        },
      });
    }
    if (!external) steps.push({
      label: "re-export with artifacts",
      run: () => runAndWait("run_export", exportReq(p.final, {
        vramList: vramPath, usageSeed: usagePath, layerOrder: layerPath,
        ...(withCorrection ? { correction: correctionPath } : {}),
      })),
    });
    steps.push({
      label: "run script",
      run: async () => {
        const cmd = runCommandLine(plan, withCorrection);
        try { await invoke("write_text_file", { path: p.script, text: `@echo off\r\n${cmd}\r\npause\r\n` }); }
        catch (e) { appendLog(`run script failed: ${String(e)}`, "err"); return false; }
        appendLog(`Run script: ${p.script}\n${cmd}`, "ok");
        return true;
      },
    });
    steps.push({
      label: "verify with engine",
      run: async () => {
        try {
          const msg = await invoke<string>("verify_optimized", {
            req: {
              repoRoot: getVal("repoRoot"), traceBin: getVal("traceBin") || null,
              model: runModel, vramFile: external ? vramPath : "model",
              correction: withCorrection ? (external ? correctionPath : "model") : null,
            },
          });
          appendLog(msg, "ok");
          return true;
        } catch (e) { appendLog(`verification failed: ${String(e)}`, "err"); return false; }
      },
    });

    for (let i = 0; i < steps.length; i++) {
      setRunMsg("optStatus", `${i + 1}/${steps.length}: ${steps[i].label}`, "busy");
      appendLog(`--- optimize step ${i + 1}/${steps.length}: ${steps[i].label} ---`, "cmd");
      if (!(await steps[i].run())) {
        appendLog("optimize stopped: a step failed", "err");
        setRunMsg("optStatus", `Stopped at step ${i + 1}: ${steps[i].label}`, "err");
        runEnd("err");
        return;
      }
    }
    $<HTMLButtonElement>("revealOutput").disabled = false;
    runEnd("ok");
    toast("Optimized model ready — see run-optimized.cmd", "ok");
  } catch (e) {
    appendLog(`optimize error: ${String(e)}`, "err");
    setRunMsg("optStatus", "Failed — see console", "err");
    runEnd("err");
  }
}

// --------------------------------------------------------- artifacts
async function startVram() {
  const recs = linesVal("vramRecs");
  if (!getVal("vramOut")) { setRunMsg("vramStatus", "Output JSON is required", "err"); return; }
  if (!recs.length) { setRunMsg("vramStatus", "Add at least one recording prefix", "err"); return; }
  setRunMsg("vramStatus", "", "");
  runStart("vram list", "vramStatus");
  try {
    await invoke("run_vram_list", { req: { repoRoot: getVal("repoRoot"), pythonExe: getVal("pythonExe") || "python", outPath: getVal("vramOut"), recordings: recs, top: numVal("vramTop") } });
  } catch (e) {
    appendLog(`invoke error: ${String(e)}`, "err");
    setRunMsg("vramStatus", "Failed to start", "err");
    runEnd("err");
  }
}
async function startUsage() {
  const recs = linesVal("usageRecs");
  if (!getVal("usageOut")) { setRunMsg("usageStatus", "Output JSON is required", "err"); return; }
  if (!recs.length) { setRunMsg("usageStatus", "Add at least one recording prefix", "err"); return; }
  setRunMsg("usageStatus", "", "");
  runStart("usage seed", "usageStatus");
  try {
    await invoke("run_usage_seed", { req: { repoRoot: getVal("repoRoot"), pythonExe: getVal("pythonExe") || "python", outPath: getVal("usageOut"), recordings: recs } });
  } catch (e) {
    appendLog(`invoke error: ${String(e)}`, "err");
    setRunMsg("usageStatus", "Failed to start", "err");
    runEnd("err");
  }
}
async function startLayer() {
  const order = getVal("layerOrderText").split(/[\s,]+/).filter(Boolean).map(Number).filter((n) => Number.isInteger(n));
  if (!getVal("layerArch")) { setRunMsg("layerStatus", "Architecture is required", "err"); return; }
  if (!getVal("layerOut")) { setRunMsg("layerStatus", "Output JSON is required", "err"); return; }
  if (!order.length) { setRunMsg("layerStatus", "Add at least one layer index", "err"); return; }
  setRunMsg("layerStatus", "", "");
  runStart("layer order", "layerStatus");
  try {
    await invoke("run_layer_order", { req: { outPath: getVal("layerOut"), arch: getVal("layerArch"), order } });
  } catch (e) {
    appendLog(`invoke error: ${String(e)}`, "err");
    setRunMsg("layerStatus", "Failed to start", "err");
    runEnd("err");
  }
}
async function startCorrection() {
  const action = ($<HTMLSelectElement>("corrAction")).value;
  const req = {
    repoRoot: getVal("repoRoot"), pythonExe: getVal("pythonExe") || "python", action,
    model: getVal("corrModel") || undefined, train: getVal("corrTrain") || undefined,
    kinds: getVal("corrKinds") || undefined, out: getVal("corrOut") || undefined,
    outAll: getVal("corrOutAll") || undefined, pairs: getVal("corrPairs") || undefined,
    work: getVal("corrWork") || undefined, group: numVal("corrGroup"), extraArgs: getVal("corrExtra") || undefined,
  };
  if (action === "make" && (!req.model || !req.train || !req.kinds || !req.out)) {
    setRunMsg("correctionStatus", "Make needs model, train list, kinds and output", "err");
    return;
  }
  setRunMsg("correctionStatus", "", "");
  runStart(`correction (${action})`, "correctionStatus");
  try { await invoke("run_correction", { req }); } catch (e) {
    appendLog(`invoke error: ${String(e)}`, "err");
    setRunMsg("correctionStatus", "Failed to start", "err");
    runEnd("err");
  }
}

// --------------------------------------------------------- gguf datalist
async function fillGgufDatalist() {
  const dd = $<HTMLDataListElement>("ggufFiles");
  try {
    const paths = await invoke<string[]>("list_files", { targetId: getVal("sourceGguf") || ".", count: 24, filter: true });
    if (Array.isArray(paths) && paths.length) {
      dd.innerHTML = paths.map((v) => `<option value="${v.replace(/"/g, "&quot;")}">`).join("");
    }
  } catch { /* browser preview: no backend */ }
}

// --------------------------------------------------------- init
window.addEventListener("DOMContentLoaded", async () => {
  // first run: open the guide; afterwards remember the last tab
  const firstRun = localStorage.getItem("exporterSeenGuide") !== "1";
  localStorage.setItem("exporterSeenGuide", "1");
  switchTab(firstRun ? "guide" : localStorage.getItem("exporterLastTab") || "export");
  if (firstRun) localStorage.setItem("exporterLastTab", "export");

  // remember every field between launches
  let saveTimer: number | undefined;
  document.addEventListener("input", (e) => {
    if ((e.target as HTMLElement).closest("main, #settingsDrawer")) {
      refreshValidation();
      clearTimeout(saveTimer);
      saveTimer = window.setTimeout(saveFields, 300);
    }
  });
  document.addEventListener("change", (e) => {
    if ((e.target as HTMLElement).closest("main, #settingsDrawer")) {
      refreshValidation();
      saveFields();
    }
  });

  // nav
  $all<HTMLButtonElement>("#nav [data-tab]").forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab!)));

  // export mode
  $all<HTMLInputElement>('input[name="exportMode"]').forEach((el) => el.addEventListener("change", () => { updateExportMode(); refreshValidation(); void fillGgufDatalist(); }));

  // pickers
  $("pickSource").addEventListener("click", async () => { await pickFileTo("sourceGguf", false, ggufFilter()); suggestOutputs(); refreshValidation(); });
  $("pickOutModel").addEventListener("click", () => pickFileTo("outModel", true, ggufFilter()));
  $("pickOutSidecar").addEventListener("click", () => pickFileTo("outSidecar", true));
  $("pickTraceOut").addEventListener("click", () => pickFileTo("traceOut", true));
  $("pickVramOut").addEventListener("click", () => pickFileTo("vramOut", true, jsonFilter()));
  $("pickUsageOut").addEventListener("click", () => pickFileTo("usageOut", true, jsonFilter()));
  $("pickLayerOut").addEventListener("click", () => pickFileTo("layerOut", true, jsonFilter()));
  $("pickCorrOut").addEventListener("click", () => pickFileTo("corrOut", true));
  $("pickCorrOutAll").addEventListener("click", () => pickFileTo("corrOutAll", true));
  $all<HTMLButtonElement>(".pick-file").forEach((b) =>
    b.addEventListener("click", () => pickFileTo(b.dataset.target!, false, b.dataset.filter === "gguf" ? ggufFilter() : undefined)));
  $all<HTMLButtonElement>(".pick-dir").forEach((b) => b.addEventListener("click", () => pickDirTo(b.dataset.target!)));
  $("pickRepo").addEventListener("click", () => pickDirTo("repoRoot"));
  $("pickOptPromptDir").addEventListener("click", async () => { await pickDirTo("optPromptDir"); refreshValidation(); });
  $("pickOptOutDir").addEventListener("click", async () => { await pickDirTo("optOutDir"); refreshValidation(); });

  // run buttons
  $("runExport").addEventListener("click", startExport);
  $("runTrace").addEventListener("click", startTrace);
  $("runBatchPresets").addEventListener("click", startBatch);
  $("runOptimize").addEventListener("click", startOptimize);
  $("runVram").addEventListener("click", startVram);
  $("runUsage").addEventListener("click", startUsage);
  $("runLayer").addEventListener("click", startLayer);
  $("runCorrection").addEventListener("click", startCorrection);

  // Ctrl+Enter runs the visible pane
  const paneBtn: Record<string, string> = {
    "pane-export": "runExport", "pane-trace": "runTrace", "pane-optimize": "runOptimize", "pane-vram": "runVram",
    "pane-usage": "runUsage", "pane-layer": "runLayer", "pane-correction": "runCorrection",
  };

  // suggested output paths beside the source model
  input("sourceGguf").addEventListener("input", suggestOutputs);

  // preset corpus + chat formats
  loadCustomFormats();
  renderCustomEditor();
  $("addCustomFormat").addEventListener("click", () => {
    customFormats.push({
      name: `Custom ${customFormats.length + 1}`,
      template: "[SYSTEM]<|im_start|>system\n{text}<|im_end|>\n[/SYSTEM][USER]<|im_start|>user\n{text}<|im_end|>\n[/USER][ASSISTANT]<|im_start|>assistant\n{text}<|im_end|>\n[/ASSISTANT][GEN]<|im_start|>assistant\n[/GEN]",
    });
    saveCustomFormats();
    renderCustomEditor();
    refreshFormatOptions(customFormats[customFormats.length - 1].name);
  });
  fillPresetTopics();
  fillFormats();
  fillPresetList();
  $("presetTopic").addEventListener("change", () => {
    fillPresetList();
    $<HTMLSelectElement>("optTopic").value = $<HTMLSelectElement>("presetTopic").value;
  });
  $("optTopic").addEventListener("change", () => {
    $<HTMLSelectElement>("presetTopic").value = $<HTMLSelectElement>("optTopic").value;
    fillPresetList();
  });
  $("presetPick").addEventListener("change", insertPreset);
  $("presetFormat").addEventListener("change", () => syncFormat("presetFormat"));
  $("optChatFormat").addEventListener("change", () => syncFormat("optChatFormat"));

  // optimize pipeline options
  const updatePromptSource = () => $("optPromptDirRow").classList.toggle("hidden", $<HTMLSelectElement>("optPromptSource").value !== "folder");
  const updateSkipExport = () => $("optExistingTwRow").classList.toggle("hidden", !$<HTMLInputElement>("optSkipExport").checked);
  updatePromptSource();
  updateSkipExport();
  $("optPromptSource").addEventListener("change", updatePromptSource);
  $("optSkipExport").addEventListener("change", updateSkipExport);
  $("optInspectBtn").addEventListener("click", () => void inspectSelected());
  $("previewOptimize").addEventListener("click", () => void previewOptimizePlan());
  $("revealOutput").addEventListener("click", async () => {
    if (!lastOutputDir) return;
    try { await invoke("reveal_path", { path: lastOutputDir }); }
    catch (e) { appendLog(`reveal failed: ${String(e)}`, "err"); }
  });

  restoreFields();
  updateExportMode();
  updatePromptSource();
  updateSkipExport();
  syncFormat("presetFormat");

  // console
  const consoleEl = $("console");
  if (localStorage.getItem("exporterConsoleCollapsed") === "1") consoleEl.classList.add("collapsed");
  $("consoleToggle").addEventListener("click", () => {
    consoleEl.classList.toggle("collapsed");
    localStorage.setItem("exporterConsoleCollapsed", consoleEl.classList.contains("collapsed") ? "1" : "0");
  });
  $("clearBtn").addEventListener("click", () => { $("log").textContent = ""; });
  $("logToFile").addEventListener("click", () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([$("log").textContent ?? ""], { type: "text/plain" }));
    a.download = `tokenwing-export-${new Date().toISOString().replace(/[:.]/g, "-")}.log`;
    a.click();
  });
  $("cancelBtn").addEventListener("click", async () => {
    try {
      const ok = await invoke<boolean>("cancel_running");
      appendLog(ok ? "cancel signal sent to running process" : "no running process", ok ? "cmd" : "err");
      if (ok) setConsoleState("busy", "cancelling");
    } catch (e) {
      appendLog(`cancel error: ${String(e)}`, "err");
    }
  });

  // settings
  $("settingsBtn").addEventListener("click", openSettings);
  $("closeSettings").addEventListener("click", closeSettings);
  $("settingsOverlay").addEventListener("click", closeSettings);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { closeSettings(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      const pane = $all<HTMLElement>("main .pane").find((p) => p.classList.contains("active"));
      const id = pane ? paneBtn[pane.id] : undefined;
      const btn = id ? $<HTMLButtonElement>(id) : null;
      if (btn && !btn.disabled) btn.click();
    }
  });
  $("detectRepoBtn").addEventListener("click", async () => {
    input("repoRoot").value = "";
    await detectRepoRoot();
    toast(getVal("repoRoot") ? "Repo root detected" : "Repo not found", getVal("repoRoot") ? "ok" : "err");
  });
  input("repoRoot").addEventListener("input", () => {
    const v = getVal("repoRoot");
    if (v) updateRepoChip("ok", v.split(/[\\/]/).pop() || v);
    else updateRepoChip("scan", "scanning…");
  });
  $("envCheckBtn").addEventListener("click", async () => {
    const el = $("envResult");
    el.hidden = false;
    el.textContent = "checking…";
    try {
      const info = await invoke<{ repoPath: string | null; pythonVersion: string | null; traceBin: string | null }>("check_env", {
        repoRoot: getVal("repoRoot") || null, pythonExe: getVal("pythonExe") || "python", traceBin: getVal("traceBin") || null,
      });
      el.innerHTML = "";
      const row = (ok: boolean, label: string, value: string) => {
        const d = document.createElement("div");
        d.className = ok ? "env-ok" : "env-err";
        d.textContent = `${ok ? "+ ok" : "- missing"}  ${label}: ${value}`;
        el.appendChild(d);
      };
      row(!!info.repoPath, "repo root", info.repoPath || "not found (set it above)");
      row(!!info.pythonVersion, "python", info.pythonVersion || `"${getVal("pythonExe") || "python"}" did not run`);
      row(!!info.traceBin, "llama-moe-trace", info.traceBin || "not found — build it under build\\bin*");
    } catch (e) {
      el.textContent = `check failed: ${String(e)}`;
    }
  });

  // backend events (no Tauri IPC in plain browser preview — ignore there)
  try {
    await listen<string>("export-log", (e) => appendLog(e.payload));
    await listen<string>("task-done", (e) => {
      appendLog(e.payload, "ok");
      if (taskWaiter) { const r = taskWaiter; taskWaiter = null; r(true); return; }
      if (currentTask.startsWith("trace") && lastTracePrefix) addRecordingToPanes(lastTracePrefix);
      runEnd("ok");
      toast("Done", "ok");
    });
    await listen<string>("task-error", (e) => {
      appendLog(e.payload, "err");
      if (taskWaiter) { const r = taskWaiter; taskWaiter = null; r(false); return; }
      const firstLine = e.payload.trim().split(/\r?\n/)[0] || "Error";
      if (currentMsgId) setRunMsg(currentMsgId, firstLine.slice(0, 160), "err");
      runEnd("err");
      toast("Error", "err");
    });
    await listen<string>("export-done", (e) => { appendLog(e.payload, "ok"); runEnd("ok"); toast("Done", "ok"); });
    await listen<string>("export-error", (e) => { appendLog(e.payload, "err"); runEnd("err"); toast("Error", "err"); });
  } catch { /* browser preview */ }

  await detectRepoRoot();
  void fillGgufDatalist();
  setConsoleState("", "idle");
  refreshValidation();
});
