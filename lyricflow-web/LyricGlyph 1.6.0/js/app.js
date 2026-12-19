import { decodeFile, resample, mixToMono, computePeaks, encodeOgg, encodeWav } from "./audio.js";
import { Waveform } from "./waveform.js";
import { transcribe } from "./transcribe.js";
import { normalizeText, parseLyricsWithLines, selectLyricsForTiming, alignLyrics, eventsFromRaw } from "./lyrics.js";
import { renderJs, ExportError, sanitizeSongKey, normalizeFilename, sortEvents, summarizeEvents } from "./exporter.js";
import {
  DISPLAY_MODES, COLOR_MODES, RAINBOW_SCOPES, PALETTE, EMPHASIS_COLORS, SIZE_LIMITS, DEFAULT_LOOK,
  normalizeLook, parseColor, toHex, computeLines, glyphBases, styleWord,
} from "./addon-style.js";
import { readTags } from "./tags.js";
import { openAddon, installSongs, looksLikeOgg, AddonError } from "./addon.js";
import { makeProject, createProjectId, saveProject, listProjects, removeSongFromProject } from "./project-store.js";
import { romanizeLyrics, romanizeRecognizedWords } from "./romanize.js";
import { toggleAutoEmphasis } from "./auto-emphasis.js";
import {
  MODEL_CACHE_OPTIONS, normalizeSettings, projectForStorage,
  clearSongAudioCache, clearModelCache,
} from "./cache-manager.js";
import {
  DEFAULT_WHISPER_MODEL,
  getAsrEngine,
  isIndicWhisperLanguage,
  isVisibleAsrLanguage,
  selectWhisperSettings,
} from "./whisper-options.js";

const $ = (id) => document.getElementById(id);
const NUDGE = 0.05;

const S = {
  file: null, bytes: null, buffer: null, duration: 0,
  stereo: null, mono22: null, vocal22: null, vocal16: null, orig16: null, origUrl: null, vocalUrl: null,
  events: [], sel: new Set(), nextId: 1, ver: 0, sortedCache: null,
  raw: null,
  mode: "orig", addon: null, busy: false, asrJob: null, nameTouched: false, region: null,
  manualVocalBuffer: null, manualInstrumentalBuffer: null, manualMixBuffer: null,
  manualVocalUrl: null, manualInstrumentalUrl: null, vocalFile: null, instrumentalFile: null,
  project: null, currentSongId: null, sourceAddonSlot: null, sourceAddonId: null, addonEditMode: false, look: normalizeLook({}),
};
window.__lf = { S }; // handy for debugging in the browser console
const undoHistory = [], redoHistory = [];
const HISTORY_LIMIT = 100;
function captureHistory() {
  return { events: S.events.map((event) => ({ ...event })), selection: [...S.sel] };
}
function historyCheckpoint() {
  undoHistory.push(captureHistory());
  if (undoHistory.length > HISTORY_LIMIT) undoHistory.shift();
  redoHistory.length = 0;
  refreshHistoryButtons();
}
function clearHistory() {
  undoHistory.length = 0;
  redoHistory.length = 0;
  refreshHistoryButtons();
}
function refreshHistoryButtons() {
  const undo = $("undo"), redo = $("redo");
  if (undo) undo.disabled = !undoHistory.length;
  if (redo) redo.disabled = !redoHistory.length;
}
function restoreHistory(snapshot) {
  S.events = snapshot.events.map((event) => ({ ...event }));
  S.sel = new Set(snapshot.selection.filter((id) => S.events.some((event) => event.id === id)));
  S.nextId = Math.max(S.nextId, ...S.events.map((event) => event.id + 1), 1);
  S.ver++;
  renderWords();
  refreshHistoryButtons();
}
function undo() {
  const previous = undoHistory.pop();
  if (!previous) return;
  redoHistory.push(captureHistory());
  restoreHistory(previous);
}
function redo() {
  const next = redoHistory.pop();
  if (!next) return;
  undoHistory.push(captureHistory());
  restoreHistory(next);
}

// ------------------------------------------------------------------ small helpers
const store = {
  get(k, d) { try { const v = localStorage.getItem("lf." + k); return v === null ? d : v; } catch { return d; } },
  set(k, v) { try { localStorage.setItem("lf." + k, v); } catch { /* storage may be blocked */ } },
};
function readStudioSettings() {
  try { return normalizeSettings(JSON.parse(store.get("settings", "null"))); }
  catch { return normalizeSettings(null); }
}
let studioSettings = readStudioSettings();
const noAudioCache = new Set();
function applyMotionSettings() {
  document.body.classList.toggle("reduce-motion", studioSettings.reduceMotion);
  updateAmbientAnimation();
}
function persistStudioSettings() {
  store.set("settings", JSON.stringify(studioSettings));
  applyMotionSettings();
}
let toastTimer;
function toast(msg) {
  const t = $("toast"); if (!t) return;
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 3800);
}
function status(id, text, kind = "") {
  const el = $(id);
  if (!el) { console.warn(`LyricGlyph: status element #${id} is missing`); return; }
  el.textContent = text || "";
  el.className = "status" + (kind ? " " + kind : "");
}
function chip(id, state, label) {
  const c = $(id); if (!c) { console.warn(`LyricGlyph: chip element #${id} is missing`); return; }
  c.className = "chip " + state; c.textContent = label;
}
function bar(id, pct) {
  const b = $(id);
  if (pct === null || pct === undefined) { b.hidden = true; return; }
  b.hidden = false; b.classList.toggle("indet", pct < 0);
  if (pct >= 0) b.firstElementChild.style.width = Math.min(100, pct) + "%";
}
function fmtClock(sec) { sec = Math.max(0, sec || 0); const m = Math.floor(sec / 60); return `${m}:${(sec - m * 60).toFixed(2).padStart(5, "0")}`; }
function parseTime(text) {
  const t = String(text).trim().replace(",", ".");
  let v;
  if (t.includes(":")) { const [m, s] = t.split(":"); v = Number(m) * 60 + Number(s); } else v = Number(t);
  if (!Number.isFinite(v) || v < 0) throw new Error("bad time");
  return v;
}
function download(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
const nextFrame = () => new Promise((r) => setTimeout(r, 0));

// ------------------------------------------------------------------ audio element + waveform
const audio = $("audio");
audio.preservesPitch = true;
const wave = new Waveform($("wave"), { onSeek: (t) => { audio.currentTime = t; tick(); } });

function setSource(mode) {
  const t = audio.currentTime || 0, was = !audio.paused;
  S.mode = mode;
  const url = S.origUrl;
  audio.src = url;
  audio.addEventListener("loadedmetadata", () => { audio.currentTime = t; audio.playbackRate = Number($("speed").value); if (was) audio.play(); }, { once: true });
}
audio.addEventListener("error", async () => {
  // Some browsers (notably iOS Safari) cannot play OGG: fall back to a WAV made from the decoded audio.
  if (S.mode === "orig" && S.mono22 && !S.fallbackWav) {
    S.fallbackWav = URL.createObjectURL(encodeWav([S.mono22], 22050));
    S.origUrl = S.fallbackWav; audio.src = S.fallbackWav;
    toast("This browser cannot play that format directly - using a converted preview.");
  }
});

const ambientCanvas = $("ambientCanvas");
let ambientFrame = 0;
let ambientContext = null;
let ambientWidth = 0;
let ambientHeight = 0;
let ambientParticles = [];
let ambientTimer = 0;
const ambientPointer = { x: 0, y: 0, active: false };
const ambientPointerSmooth = { x: 0, y: 0 };
function resizeAmbient() {
  if (!ambientCanvas) return;
  const ratio = Math.min(0.6, (window.devicePixelRatio || 1) * 0.6);
  ambientWidth = window.innerWidth;
  ambientHeight = window.innerHeight;
  ambientCanvas.width = Math.round(ambientWidth * ratio);
  ambientCanvas.height = Math.round(ambientHeight * ratio);
  ambientContext = ambientCanvas.getContext("2d");
  ambientContext?.setTransform(ratio, 0, 0, ratio, 0, 0);
}
window.addEventListener("pointermove", (event) => {
  if (event.pointerType === "touch") return;
  ambientPointer.x = event.clientX;
  ambientPointer.y = event.clientY;
  ambientPointer.active = true;
}, { passive: true });
window.addEventListener("pointerleave", () => { ambientPointer.active = false; }, { passive: true });
function drawAmbient(time) {
  if (!ambientContext || !ambientCanvas || ambientCanvas.hidden) return;
  ambientFrame = 0;
  ambientContext.clearRect(0, 0, ambientWidth, ambientHeight);
  const tileSize = 64;
  const pointerX = ambientPointer.active ? (ambientPointer.x / Math.max(ambientWidth, 1) - 0.5) * 18 : 0;
  const pointerY = ambientPointer.active ? (ambientPointer.y / Math.max(ambientHeight, 1) - 0.5) * 18 : 0;
  ambientPointerSmooth.x += (pointerX - ambientPointerSmooth.x) * 0.045;
  ambientPointerSmooth.y += (pointerY - ambientPointerSmooth.y) * 0.045;
  const drift = (time * 0.008) % tileSize;
  const offsetX = drift + ambientPointerSmooth.x;
  const offsetY = drift + ambientPointerSmooth.y;
  const columns = Math.ceil(ambientWidth / tileSize) + 2;
  const rows = Math.ceil(ambientHeight / tileSize) + 2;
  ambientContext.fillStyle = "rgba(125, 177, 89, 0.09)";
  for (let row = -1; row < rows; row++) {
    for (let column = -1; column < columns; column++) {
      if ((row + column) % 2 === 0) {
        ambientContext.fillRect(column * tileSize - offsetX, row * tileSize - offsetY, tileSize, tileSize);
      }
    }
  }
  ambientTimer = setTimeout(() => {
    ambientTimer = 0;
    ambientFrame = requestAnimationFrame(drawAmbient);
  }, 40);
}
function updateAmbientAnimation() {
  if (!ambientCanvas) return;
  const shouldAnimate = !studioSettings.reduceMotion && !document.hidden;
  if (!shouldAnimate) {
    if (ambientFrame) cancelAnimationFrame(ambientFrame);
    if (ambientTimer) clearTimeout(ambientTimer);
    ambientFrame = 0;
    ambientTimer = 0;
    ambientContext?.clearRect(0, 0, ambientWidth, ambientHeight);
    return;
  }
  if (!ambientWidth) resizeAmbient();
  if (!ambientFrame && !ambientTimer) ambientFrame = requestAnimationFrame(drawAmbient);
}
window.addEventListener("resize", resizeAmbient, { passive: true });
document.addEventListener("visibilitychange", updateAmbientAnimation);
resizeAmbient();
applyMotionSettings();

let raf = 0;
function sortedEvents() {
  if (!S.sortedCache || S.sortedCache.ver !== S.ver) S.sortedCache = { ver: S.ver, list: sortEvents(S.events) };
  return S.sortedCache.list;
}
function currentWordIndex(t) {
  const L = sortedEvents(); let lo = 0, hi = L.length - 1, ans = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (L[m].time <= t + 0.02) { ans = m; lo = m + 1; } else hi = m - 1; }
  return ans;
}
// ------------------------------------------------------------------ in-game look (preview of the addon's player settings)
// Lines and per-letter colors are computed with the same rules as the addon (js/addon-style.js).
let linesCache = { ver: -1, lines: null }, basesCache = { ver: -1, bases: null };
function getLines() {
  if (linesCache.ver !== S.ver || !linesCache.lines) linesCache = { ver: S.ver, lines: computeLines(sortedEvents()) };
  return linesCache.lines;
}
function getBases() {
  if (basesCache.ver !== S.ver || !basesCache.bases) basesCache = { ver: S.ver, bases: glyphBases(sortedEvents()) };
  return basesCache.bases;
}
let lastPreviewKey = "";
const rgbCss = (c) => `rgb(${c[0]},${c[1]},${c[2]})`;
function renderPreview(i) {
  const look = S.look, g = $("glyph"), box = $("glyphText");
  const L = sortedEvents();
  const lines = i >= 0 ? getLines() : null;
  const line = lines ? lines.lineOf[i] : -1;
  const key = `${JSON.stringify(look)}|${S.ver}|${i < 0 ? "-" : look.displayMode === "line" ? "L" + line : "W" + i}`;
  if (key === lastPreviewKey) return;
  lastPreviewKey = key;
  g.dataset.mode = look.displayMode; g.classList.toggle("idle", i < 0);
  box.textContent = "";
  if (i < 0) { const sp = document.createElement("span"); sp.className = "gw"; sp.textContent = "-"; box.appendChild(sp); return; }
  const from = look.displayMode === "line" ? lines.first[line] : i, to = look.displayMode === "line" ? lines.last[line] : i;
  const bases = getBases();
  for (let k = from; k <= to; k++) {
    const st = styleWord(L[k], k, bases[k], look);
    const w = document.createElement("span"); w.className = "gw"; w.style.setProperty("--scale", st.scale);
    for (const l of st.letters) { const c = document.createElement("i"); c.textContent = l.ch; c.style.color = rgbCss(l.rgb); c.style.fontStyle = "normal"; w.appendChild(c); }
    box.appendChild(w);
  }
  // Long lines / big text: shrink to fit the preview box, like the addon shrinks oversized lines.
  let fit = 1; box.style.setProperty("--fit", "1");
  for (let pass = 0; pass < 4; pass++) {
    const r = box.getBoundingClientRect(), over = Math.max(r.height / (g.clientHeight * 0.94), box.scrollWidth / (g.clientWidth * 0.98));
    if (over <= 1) break;
    fit = Math.max(0.2, (fit / over) * 0.98); box.style.setProperty("--fit", fit.toFixed(3));
  }
}
function setLook(patch) {
  S.look = normalizeLook({ ...S.look, ...patch });
  store.set("look", JSON.stringify(S.look));
  syncLookUi(); lastPreviewKey = ""; tick();
}
function syncLookUi() {
  const l = S.look;
  $("card-look").dataset.colorMode = l.colorMode;
  for (const seg of document.querySelectorAll(".seg[data-look]")) for (const b of seg.children) b.classList.toggle("active", b.dataset.v === l[seg.dataset.look]);
  for (const b of $("lookPalette").children) b.classList.toggle("active", b.dataset.v === l.colorPreset);
  for (const b of $("lookEmphasisPalette").children) b.classList.toggle("active", b.dataset.v === l.emphasisColor);
  $("lookEmphasisOn").checked = l.emphasisOn;
  for (const [id, v] of [["lookR", l.rgbR], ["lookG", l.rgbG], ["lookB", l.rgbB]]) { $(id).value = v; $(id + "Out").textContent = v; }
  $("lookSizeNormal").value = l.sizeNormal; $("lookSizeNormalOut").textContent = l.sizeNormal + "%";
  $("lookSizeEmphasis").value = l.sizeEmphasis; $("lookSizeEmphasisOut").textContent = l.sizeEmphasis + "%";
  const mode = DISPLAY_MODES.find((m) => m.id === l.displayMode).label, color = COLOR_MODES.find((m) => m.id === l.colorMode).label;
  $("previewInfo").textContent = `${mode} · ${color}`;
}
function buildLookUi() {
  const lists = { displayMode: DISPLAY_MODES, colorMode: COLOR_MODES, rainbowScope: RAINBOW_SCOPES };
  for (const seg of document.querySelectorAll(".seg[data-look]")) {
    for (const o of lists[seg.dataset.look]) {
      const b = document.createElement("button"); b.type = "button"; b.textContent = o.label; b.dataset.v = o.id;
      b.addEventListener("click", () => setLook({ [seg.dataset.look]: o.id })); seg.appendChild(b);
    }
  }
  const swatch = (host, list, onPick) => {
    for (const o of list) {
      const b = document.createElement("button"); b.type = "button"; b.className = "swatch"; b.dataset.v = o.id;
      b.style.setProperty("--c", toHex(o.rgb)); b.title = o.label; b.setAttribute("aria-label", o.label);
      b.addEventListener("click", () => onPick(o)); host.appendChild(b);
    }
  };
  swatch($("lookPalette"), PALETTE, (o) => setLook({ colorPreset: o.id }));
  swatch($("lookEmphasisPalette"), EMPHASIS_COLORS, (o) => setLook({ emphasisColor: o.id }));
  swatch($("wordPalette"), PALETTE, (o) => applyWordColor(toHex(o.rgb)));
  $("lookEmphasisOn").addEventListener("change", (e) => setLook({ emphasisOn: e.target.checked }));
  for (const [id, key] of [["lookR", "rgbR"], ["lookG", "rgbG"], ["lookB", "rgbB"]]) $(id).addEventListener("input", (e) => setLook({ [key]: Number(e.target.value) }));
  const n = SIZE_LIMITS.normal, m = SIZE_LIMITS.emphasis;
  Object.assign($("lookSizeNormal"), { type: "range", min: n.min, max: n.max, step: n.step });
  Object.assign($("lookSizeEmphasis"), { type: "range", min: m.min, max: m.max, step: m.step });
  $("lookSizeNormal").addEventListener("input", (e) => setLook({ sizeNormal: Number(e.target.value) }));
  $("lookSizeEmphasis").addEventListener("input", (e) => setLook({ sizeEmphasis: Number(e.target.value) }));
  $("lookReset").addEventListener("click", () => setLook({ ...DEFAULT_LOOK }));
  $("openLook").addEventListener("click", () => {
    $("lookDetails").open = true;
    document.body.classList.add("look-open");
  });
  $("closeLook").addEventListener("click", () => document.body.classList.remove("look-open"));
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") document.body.classList.remove("look-open"); });
  try { S.look = normalizeLook(JSON.parse(store.get("look", "{}"))); } catch { S.look = normalizeLook({}); }
  $("lookDetails").open = window.matchMedia("(min-width: 1000px)").matches;
  syncLookUi();
}

let lastCurId = null;
function tick() {
  const t = audio.currentTime || 0;
  $("time").textContent = `${fmtClock(t)} / ${fmtClock(S.duration)}`;
  wave.setHead(t, !audio.paused && $("follow").checked);
  const timelineHead = timeline?._playhead;
  const timelineHandle = timeline?._headHandle;
  if (timelineHead) timelineHead.style.left = `${Math.max(0, t * timelineScale)}px`;
  if (timelineHandle) timelineHandle.style.left = `${Math.max(0, t * timelineScale)}px`;
  const i = currentWordIndex(t), ev = i >= 0 ? sortedEvents()[i] : null;
  const shown = ev && t - ev.time < 4 ? ev : null;
  renderPreview(shown ? i : -1);
  const id = shown ? shown.id : null;
  if (id !== lastCurId) {
    lastCurId = id;
    for (const r of $("list").querySelectorAll(".row.cur")) r.classList.remove("cur");
    if (id !== null) {
      const row = $("list").querySelector(`.row[data-id="${id}"]`);
      if (row) { row.classList.add("cur"); if (!audio.paused && $("follow").checked) keepVisible(row); }
    }
  }
  if (S.region && !audio.paused && t >= S.region[1]) {
    if ($("loop").checked) audio.currentTime = S.region[0]; else { audio.pause(); audio.currentTime = S.region[1]; }
  }
}
function keepVisible(row) {
  const list = $("list"), top = row.offsetTop, bottom = top + row.offsetHeight;
  if (top < list.scrollTop || bottom > list.scrollTop + list.clientHeight) list.scrollTop = top - list.clientHeight / 3;
}
function loop() { tick(); if (!audio.paused) raf = requestAnimationFrame(loop); }
audio.addEventListener("play", () => { $("play").textContent = "Pause"; cancelAnimationFrame(raf); raf = requestAnimationFrame(loop); });
audio.addEventListener("pause", () => { $("play").textContent = "Play"; tick(); });
audio.addEventListener("seeked", tick);
audio.addEventListener("ended", () => { $("play").textContent = "Play"; });

function togglePlay() { if (!S.buffer) return; if (audio.paused) { S.region = null; wave.setRegion(null); audio.play(); } else audio.pause(); }
$("play").onclick = togglePlay;
$("stop").onclick = () => { audio.pause(); audio.currentTime = 0; S.region = null; wave.setRegion(null); tick(); };
$("fit").onclick = () => wave.fit();
$("speed").onchange = () => { audio.playbackRate = Number($("speed").value); };

// ------------------------------------------------------------------ Google lyrics search + in-app mini browser
function lyricsSearchUrl(query) {
  return "https://www.google.com/search?" + new URLSearchParams({ q: query + " lyrics" });
}
function currentLyricsQuery() {
  const title = $("title").value.trim();
  return title ? `${title} lyrics` : "song lyrics";
}
function openLyricsSearch() {
  const query = currentLyricsQuery();
  $("miniQuery").value = query;
  $("miniBrowser").hidden = false;
  window.open(lyricsSearchUrl(query), "_blank", "noopener,noreferrer");
}
$("googleSearch").onclick = () => window.open(lyricsSearchUrl(currentLyricsQuery()), "_blank", "noopener,noreferrer");
$("openMiniSearch").onclick = openLyricsSearch;
$("miniGo").onclick = () => {
  const q = $("miniQuery").value.trim() || currentLyricsQuery();
  $("miniQuery").value = q;
  window.open(lyricsSearchUrl(q), "_blank", "noopener,noreferrer");
};
$("miniQuery").addEventListener("keydown", e => { if (e.key === "Enter") $("miniGo").click(); });
$("miniClose").onclick = () => { $("miniBrowser").hidden = true; };
$("miniPaste").onclick = async () => {
  try {
    const copied = await navigator.clipboard.readText();
    if (!copied.trim()) { toast("Clipboard is empty. Copy the lyrics first."); return; }
    const area = $("lyricsText");
    area.value = area.value.trim() ? area.value.trimEnd() + "\n" + copied.trim() : copied.trim();
    area.dispatchEvent(new Event("input", { bubbles: true }));
    toast("Copied lyrics pasted. Review them before applying.");
  } catch {
    toast("Clipboard access was blocked. Paste directly into the lyrics box instead.");
    $("lyricsText").focus();
  }
};


// ------------------------------------------------------------------ loading a song
const drop = $("drop");
$("file").onchange = (e) => e.target.files[0] && loadFile(e.target.files[0]);
["dragenter", "dragover"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over"); }));
["dragleave", "drop"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
drop.addEventListener("drop", (e) => { const f = e.dataTransfer.files[0]; if (f) loadFile(f); });

function setBusy(b) {
  S.busy = b;
  for (const id of ["auto", "googleSearch", "openMiniSearch", "runAsr", "applyLyr", "separateVocals", "importVocalBtn", "importInstrumentalBtn"]) $(id).disabled = b || !enabledNow(id);
  $("cancelAsr").hidden = !(b && S.asrJob);
}
function enabledNow(id) {
  if (id === "importVocalBtn" || id === "importInstrumentalBtn") return true;
  if (id === "separateVocals") return !!S.buffer && !!S.file;
  if (!S.buffer) return false;
  if (id === "applyLyr") return !!S.raw;
  return true;
}
function refreshEnabled() { setBusy(S.busy); }

async function loadFile(file) {
  if (S.busy) return;
  S.currentSongId = null; S.sourceAddonSlot = null; S.sourceAddonId = null; S.addonEditMode = false; S.nameTouched = false;
  setBusy(true);
  status("autoStatus", "Reading the song...");
  bar("bar", -1);
  try {
    resetSong();
    const { bytes, buffer } = await decodeFile(file);
    Object.assign(S, { file, bytes, buffer, duration: buffer.duration, vocal22: null, vocal16: null });
    const st = await resample(buffer, 22050, 2);
    const l = st.getChannelData(0).slice(), r = st.numberOfChannels > 1 ? st.getChannelData(1).slice() : l;
    S.mono22 = mixToMono(l, r);
    const pk = computePeaks(S.mono22, 22050, 100);
    wave.setData(pk.peaks, pk.perSecond, S.duration);
    S.origUrl = URL.createObjectURL(file); audio.src = S.origUrl; audio.playbackRate = Number($("speed").value);
    const tags = readTags(bytes, file.name);
    $("title").value = tags.title; $("artist").value = tags.artist || ""; $("expTitle").value = tags.title; $("expTitle").dataset.userEdited = "";
    if (!S.nameTouched) $("expName").value = sanitizeSongKey(tags.title) + ".js";
    $("dropMain").textContent = file.name;
    $("dropHint").textContent = `${fmtClock(S.duration)} - ${(file.size / 1048576).toFixed(1)} MB - tap to change`;
    for (const id of ["play", "stop"]) $(id).disabled = false;
    status("autoStatus", "Audio loaded. Continue with lyrics.", "ok");
    tick();
    showWorkflowStep("lyrics");
  } catch (err) {
    status("autoStatus", err.message, "err");
  } finally { bar("bar", null); setBusy(false); refreshWordsUi(); }
}
function resetSong() {
  audio.pause();
  for (const u of [S.fallbackWav, S.manualVocalUrl, S.manualInstrumentalUrl]) if (u) URL.revokeObjectURL(u);
  if (S.origUrl) URL.revokeObjectURL(S.origUrl);
  if (S.vocalUrl) URL.revokeObjectURL(S.vocalUrl);
  if (S.instrumentalUrl) URL.revokeObjectURL(S.instrumentalUrl);
  for (const url of (S.stemUrls || [])) { try { URL.revokeObjectURL(url); } catch {} }
  for (const id of ["vocalPreview", "instrumentalPreview"]) { const el = $(id); if (el) { el.pause(); el.removeAttribute("src"); el.load(); el.hidden = true; } }
  Object.assign(S, { orig16: null, vocal16: null, vocal22: null, vocalUrl: null, instrumentalUrl: null, stemUrls: [], fallbackWav: null, origUrl: null, raw: null, mode: "orig", region: null, manualVocalBuffer: null, manualInstrumentalBuffer: null, manualMixBuffer: null, manualVocalUrl: null, manualInstrumentalUrl: null, sourceAddonSlot: null, sourceAddonId: null, addonEditMode: false });
  for (const id of ["manualVocalFile", "manualInstrumentalFile"]) $(id).value = "";
  status("manualStemStatus", "");
  $("clearManualStems").disabled = true;
  S.events = []; S.sel.clear(); S.ver++; clearHistory();
  chip("chip-lyr", "", "waiting"); chip("chip-asr", "", "waiting");
  for (const id of ["lyrStatus", "asrStatus"]) status(id, "");
  $("lyricsText").value = "";
  renderWords();
}

// ------------------------------------------------------------------ manual stem import + mix for final addon audio
async function prepareWhisperFromBuffer(buffer) {
  const vocalStereo = await resample(buffer, 22050, 2);
  const left = vocalStereo.getChannelData(0).slice();
  const right = vocalStereo.numberOfChannels > 1 ? vocalStereo.getChannelData(1).slice() : left;
  S.vocal22 = mixToMono(left, right);
  S.vocal16 = null;
}

async function buildManualStemMix() {
  const vf = $("manualVocalFile").files[0];
  const inf = $("manualInstrumentalFile").files[0];
  if (!vf || !inf) {
    status("manualStemStatus", !vf ? "Choose a vocal file, then choose the instrumental file." : "Vocal selected. Now choose the instrumental file to finish setup.");
    return;
  }
  if (S.busy) return;
  setBusy(true);
  status("manualStemStatus", "Decoding both stems locally...");
  try {
    const [vocalDecoded, instrumentalDecoded] = await Promise.all([decodeFile(vf), decodeFile(inf)]);
    const vocal = vocalDecoded.buffer, instrumental = instrumentalDecoded.buffer;
    const hasOriginalSong = !!S.buffer;
    const referenceDuration = S.duration || Math.max(vocal.duration, instrumental.duration);
    if (Math.abs(vocal.duration - instrumental.duration) > 0.75) {
      throw new Error(`Stem lengths differ by ${Math.abs(vocal.duration - instrumental.duration).toFixed(2)}s. Re-export both stems with matching start/end points.`);
    }
    if (S.buffer && (Math.abs(vocal.duration - referenceDuration) > 1.5 || Math.abs(instrumental.duration - referenceDuration) > 1.5)) {
      throw new Error("These stems do not match the currently imported song duration. Make sure you selected stems from this song.");
    }
    const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!OfflineCtx) throw new Error("OfflineAudioContext is not supported in this browser. Use the latest Chrome or Edge.");
    const sampleRate = hasOriginalSong ? S.buffer.sampleRate : Math.max(vocal.sampleRate, instrumental.sampleRate);
    const duration = hasOriginalSong ? S.duration : Math.max(vocal.duration, instrumental.duration);
    const frames = Math.max(1, Math.ceil(duration * sampleRate));
    const ctx = new OfflineCtx(2, frames, sampleRate);
    const vSrc = ctx.createBufferSource(), iSrc = ctx.createBufferSource();
    const vGain = ctx.createGain(), iGain = ctx.createGain();
    vSrc.buffer = vocal; iSrc.buffer = instrumental;
    // Equal-power-safe headroom: each stem starts at -6 dB to reduce clipping.
    vGain.gain.value = 0.5; iGain.gain.value = 0.5;
    vSrc.connect(vGain).connect(ctx.destination); iSrc.connect(iGain).connect(ctx.destination);
    vSrc.start(0); iSrc.start(0);
    status("manualStemStatus", "Preparing the combined track and vocal transcription audio...");
    const mixed = await ctx.startRendering();
    const oldUrls = new Set([S.vocalUrl, S.instrumentalUrl, ...(S.stemUrls || []), S.manualVocalUrl, S.manualInstrumentalUrl].filter(Boolean));
    for (const url of oldUrls) { try { URL.revokeObjectURL(url); } catch {} }
    S.stemUrls = [];
    S.manualVocalBuffer = vocal;
    S.manualInstrumentalBuffer = instrumental;
    S.manualMixBuffer = mixed;
    S.manualVocalUrl = URL.createObjectURL(vf);
    S.manualInstrumentalUrl = URL.createObjectURL(inf);
    S.vocalUrl = S.manualVocalUrl;
    S.instrumentalUrl = S.manualInstrumentalUrl;
    const vp = $("vocalPreview"), ip = $("instrumentalPreview");
    vp.src = S.manualVocalUrl; vp.hidden = false;
    ip.src = S.manualInstrumentalUrl; ip.hidden = false;
    // Manual-only workflow: the two stems are enough to initialize the editor.
    // Keep an already imported original song as the main source when one exists.
    if (!hasOriginalSong) {
      S.buffer = mixed;
      S.duration = mixed.duration;
      S.bytes = null;
      S.file = null;
      const mixChannels = [];
      for (let c = 0; c < Math.min(2, mixed.numberOfChannels); c++) mixChannels.push(mixed.getChannelData(c));
      const mixMono = mixToMono(mixChannels[0], mixChannels[1] || mixChannels[0]);
      S.mono22 = mixMono;
      const peaks = computePeaks(mixMono, mixed.sampleRate, 100);
      wave.setData(peaks.peaks, peaks.perSecond, S.duration);
      if (S.origUrl) URL.revokeObjectURL(S.origUrl);
      S.origUrl = URL.createObjectURL(encodeWav(mixChannels, mixed.sampleRate));
      audio.src = S.origUrl;
      audio.playbackRate = Number($("speed").value);
      for (const id of ["play", "stop"]) $(id).disabled = false;
      $("dropMain").textContent = "Vocal + Instrument imported";
      $("dropHint").textContent = `${fmtClock(S.duration)} - manual stems ready`;
      status("autoStatus", "Manual stems ready. You can now generate lyrics without importing the original song.", "ok");
    }
    await prepareWhisperFromBuffer(vocal);
    chip("chip-asr", "done", "manual vocals ready");
    $("clearManualStems").disabled = false;
    if ($("addonAudio")?.options[0]) $("addonAudio").options[0].textContent = "Vocal + instrumental mix (manual stems)";
    status("manualStemStatus", "Both stems loaded. Whisper will use vocals; MCAddon export will automatically mix vocals + instrumental.", "ok");
    showWorkflowStep("lyrics");
  } catch (err) {
    S.manualVocalBuffer = S.manualInstrumentalBuffer = S.manualMixBuffer = null;
    S.vocal22 = S.vocal16 = null;
    status("manualStemStatus", err?.message || String(err), "err");
  } finally { setBusy(false); }
}
$("importVocalBtn").onclick = () => { if (!S.busy) $("manualVocalFile").click(); };
$("importInstrumentalBtn").onclick = () => { if (!S.busy) $("manualInstrumentalFile").click(); };
$("manualVocalFile").addEventListener("change", (e) => { S.vocalFile = e.target.files?.[0] || null; buildManualStemMix(); });
$("manualInstrumentalFile").addEventListener("change", (e) => { S.instrumentalFile = e.target.files?.[0] || null; buildManualStemMix(); });
$("clearManualStems").onclick = () => {
  S.vocalFile = S.instrumentalFile = null;
  for (const u of [S.manualVocalUrl, S.manualInstrumentalUrl]) if (u) URL.revokeObjectURL(u);
  Object.assign(S, { manualVocalBuffer: null, manualInstrumentalBuffer: null, manualMixBuffer: null, manualVocalUrl: null, manualInstrumentalUrl: null, vocal22: null, vocal16: null, vocalUrl: null, instrumentalUrl: null, stemUrls: [] });
  $("manualVocalFile").value = $("manualInstrumentalFile").value = "";
  for (const id of ["vocalPreview", "instrumentalPreview"]) { const el = $(id); el.pause(); el.removeAttribute("src"); el.load(); el.hidden = true; }
  $("clearManualStems").disabled = true;
  if ($("addonAudio")?.options[0]) $("addonAudio").options[0].textContent = "Imported song (local audio)";
  chip("chip-asr", "", "waiting");
  status("manualStemStatus", "Manual stems cleared. Whisper will use the original song unless you separate vocals again.");
};

// ------------------------------------------------------------------ local vocal separation (original audio remains the export source)
// Audio decoding / STFT preparation needs browser audio APIs and stays on the page.
// ONNX Runtime's WASM inference is proxied to its own Web Worker so the expensive
// model execution does not monopolize the UI thread.
let separationRunning = false;
const yieldToBrowser = () => new Promise((resolve) => setTimeout(resolve, 0));
$("separateVocals").onclick = async () => {
  if (!S.file || S.busy || separationRunning) return;
  const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!OfflineCtx) {
    status("sepStatus", "This browser does not support OfflineAudioContext. Please use the latest Chrome or Edge.", "err");
    return;
  }

  separationRunning = true;
  setBusy(true);
  bar("barSep", -1);
  chip("chip-asr", "run", "separating");
  let sourceUrl = null;
  let stemUrls = [];
  let currentStage = "Starting local vocal separation...";
  let separatingStartedAt = 0;
  const startedAt = Date.now();
  const showElapsed = () => {
    const elapsed = Math.floor((Date.now() - startedAt) / 1000);
    const detail = separatingStartedAt && elapsed >= 180
      ? "\nStill processing. This separator library does not expose per-cent progress, so elapsed time is shown instead."
      : "";
    status("sepStatus", `${currentStage} (${elapsed}s elapsed)${detail}`);
  };
  const elapsedTimer = setInterval(showElapsed, 1000);
  const setStage = async (message) => {
    currentStage = message;
    showElapsed();
    await yieldToBrowser();
  };

  try {
    await setStage("Preparing background AI inference (local browser processing)...");

    // This must be the exact same ONNX Runtime module instance used by
    // web-audio-separation. The import map in index.html pins the peer dependency.
    const ort = await import("onnxruntime-web");
    if (!ort?.env?.wasm) throw new Error("ONNX Runtime Web could not be initialized.");
    // Official ORT proxy-worker mode: heavy WASM inference runs in a Worker.
    // Do not silently fall back to main-thread WASM if the worker is blocked.
    ort.env.wasm.proxy = true;

    await setStage("Loading vocal-separation engine. The first run downloads the model (~67 MB)...");
    const { createSeparator } = await import("https://esm.sh/web-audio-separation@0.3.0?external=onnxruntime-web");
    if (!studioSettings.cacheModels && globalThis.caches) await clearModelCache(globalThis.caches, "vocal-separation");
    const separator = createSeparator("Kim_Vocal_2", {
      // Do not override common.primaryStemName / secondaryStemName here.
      // The model registry defines Kim_Vocal_2's primary stem as Vocals;
      // the separator returns [primary, secondary]. Keeping the registry
      // metadata intact prevents an accidental stem-name/order mismatch.
      common: { logLevel: "error" },
      mdx: {
        segmentSize: 256,
        overlap: 0.25,
        batchSize: 1,
        // Proxy-worker mode is for WASM. Avoid WebGPU here so the ONNX runtime
        // consistently keeps CPU inference off the UI thread on every device.
        executionProviders: ["wasm"],
      },
    });

    await setStage("Downloading/loading Kim Vocal 2 (~67 MB). Keep this tab open; first use can take a few minutes...");
    try { await separator.loadModel(); }
    finally {
      if (!studioSettings.cacheModels && globalThis.caches) await clearModelCache(globalThis.caches, "vocal-separation");
    }

    const sourceBlob = new Blob([await S.file.arrayBuffer()], { type: S.file.type || "application/octet-stream" });
    sourceUrl = URL.createObjectURL(sourceBlob);
    separatingStartedAt = Date.now();
    const songDuration = Number(S.duration || 0);
    await setStage(`Model ready. Separating ${fmtClock(songDuration)} of audio locally. This step may take several minutes; progress is not exposed by the separator library...`);
    const stems = await separator.separate(sourceUrl);
    if (!Array.isArray(stems) || stems.length < 1 || typeof stems[0] !== "string") {
      throw new Error("The separator finished but did not return a vocal stem.");
    }
    stemUrls = stems;
    // Keep the returned object URLs alive so the user can audition the actual stems.
    // They are revoked only when a new song is loaded or the page state is reset.
    if (S.vocalUrl) URL.revokeObjectURL(S.vocalUrl);
    if (S.instrumentalUrl) URL.revokeObjectURL(S.instrumentalUrl);
    for (const url of (S.stemUrls || [])) { try { URL.revokeObjectURL(url); } catch {} }
    S.stemUrls = stems;
    S.manualMixBuffer = null;
    S.manualVocalBuffer = S.manualInstrumentalBuffer = null;
    S.manualVocalUrl = S.manualInstrumentalUrl = null;
    // Kim_Vocal_2 is registered with Vocals as its primary stem, so index 0
    // is the vocal output and index 1 is the instrumental residual.
    S.vocalUrl = stems[0];
    S.instrumentalUrl = stems[1] || null;
    const vocalPreview = $("vocalPreview");
    vocalPreview.src = S.vocalUrl;
    vocalPreview.hidden = false;
    const instrumentalPreview = $("instrumentalPreview");
    if (S.instrumentalUrl) { instrumentalPreview.src = S.instrumentalUrl; instrumentalPreview.hidden = false; }
    const response = await fetch(stems[0]);
    if (!response.ok) throw new Error(`Could not read the vocal stem (HTTP ${response.status}).`);
    const vocalBuffer = await response.arrayBuffer();
    if (!vocalBuffer.byteLength) throw new Error("The vocal stem is empty.");

    const vocalBlob = new Blob([vocalBuffer], { type: response.headers.get("content-type") || "audio/wav" });
    const vocalFile = new File([vocalBlob], "lyricglyph-vocals.wav", { type: vocalBlob.type || "audio/wav" });
    await setStage("Preparing separated vocals for Whisper...");
    const decoded = await decodeFile(vocalFile);
    const vocalStereo = await resample(decoded.buffer, 22050, 2);
    const left = vocalStereo.getChannelData(0).slice();
    const right = vocalStereo.numberOfChannels > 1 ? vocalStereo.getChannelData(1).slice() : left;
    S.vocal22 = mixToMono(left, right);
    S.vocal16 = null;
    // Whisper uses a decoded in-memory copy; preview continues using the separator output URL.
    chip("chip-asr", "done", "vocals ready");
    status("sepStatus", "Separation complete. Listen to the vocals and instrumental previews below. Whisper will analyze vocals only; main playback and MCAddon export still use the original song.", "ok");
  } catch (err) {
    console.error("LyricGlyph vocal separation:", err);
    chip("chip-asr", "err", "separation failed");
    status("sepStatus", "Vocal separation failed: " + (err?.message || String(err)) + "\nYour original song is safe. You can still transcribe the original audio.", "err");
  } finally {
    clearInterval(elapsedTimer);
    if (sourceUrl) URL.revokeObjectURL(sourceUrl);
    bar("barSep", null);
    setBusy(false);
    separationRunning = false;
  }
};

// ------------------------------------------------------------------ step 4: transcribe + time the lyrics
const savedDevice = store.get("device", null);
const whisperSettings = selectWhisperSettings(
  store.get("model", DEFAULT_WHISPER_MODEL),
  savedDevice,
  false,
);
$("model").value = whisperSettings.model;
$("device").value = whisperSettings.device;
$("asrLanguage").value = store.get("asrLanguage", "english");
if (!isVisibleAsrLanguage($("asrLanguage").value)) $("asrLanguage").value = "english";
function updateAsrLanguageUi() {
  const hindi = getAsrEngine($("asrLanguage").value) === "indic-conformer";
  $("whisperAsrOptions").hidden = hindi;
  $("asrEngineHint").textContent = hindi
    ? "Hindi uses a local Indic model. Romanized Hindi lyrics are supported."
    : "English uses Whisper locally in your browser.";
}
updateAsrLanguageUi();
const webgpuOption = $("device").querySelector('[value="webgpu"]');
webgpuOption.disabled = !navigator.gpu;
if (navigator.gpu) {
  navigator.gpu.requestAdapter().then((adapter) => {
    webgpuOption.disabled = !adapter;
    if (!adapter && $("device").value === "webgpu") $("device").value = "wasm";
    if (adapter && savedDevice == null) $("device").value = "webgpu";
  }).catch(() => {
    webgpuOption.disabled = true;
    if ($("device").value === "webgpu") $("device").value = "wasm";
  });
}
$("model").onchange = () => store.set("model", $("model").value);
$("device").onchange = () => store.set("device", $("device").value);
$("asrLanguage").onchange = () => {
  store.set("asrLanguage", $("asrLanguage").value);
  updateAsrLanguageUi();
};
$("cancelAsr").onclick = () => { if (S.asrJob) S.asrJob.cancel(); };

// Fast linear resampling from the app's 22.05 kHz mono buffer to Whisper's 16 kHz input.
// This avoids a long OfflineAudioContext render that can look like a frozen button on phones/low-end PCs.
async function to16k(mono22) {
  if (!mono22 || !mono22.length) throw new Error("Import a song or both manual stems before transcribing.");
  const outLength = Math.max(1, Math.floor(mono22.length * 16000 / 22050));
  const out = new Float32Array(outLength);
  const ratio = 22050 / 16000;
  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio;
    const left = Math.floor(pos);
    const right = Math.min(left + 1, mono22.length - 1);
    const frac = pos - left;
    out[i] = mono22[left] * (1 - frac) + mono22[right] * frac;
  }
  return out;
}

async function runTranscribe() {
  if (!S.mono22) throw new Error("Add audio before transcribing.");
  S.raw = null;
  $("useTranscript").hidden = true;
  chip("chip-asr", "run", "working"); bar("barAsr", -1);
  let job = null;
  try {
    status("asrStatus", "Preparing audio for transcription...");
    const sourceMono = S.vocal22 || S.mono22;
    const samples = S.vocal22 ? (S.vocal16 || (S.vocal16 = await to16k(sourceMono))) : (S.orig16 || (S.orig16 = await to16k(sourceMono)));
    const language = $("asrLanguage").value;
    status("asrStatus", language === "hindi"
      ? "Starting the local Hindi model. Its first download is about 138 MB..."
      : "Starting local Whisper. The selected model downloads on first use and may be cached by your browser...");
    job = transcribe(samples, {
      model: $("model").value,
      device: $("device").value,
      language,
      cacheModels: studioSettings.cacheModels,
    }, (pct, msg) => { bar("barAsr", pct); status("asrStatus", msg); });
    S.asrJob = job; $("cancelAsr").hidden = false;
    S.raw = romanizeRecognizedWords(await job.promise, window.Sanscript);
    if (!S.raw.length) {
      chip("chip-asr", "err", "nothing heard");
      status("asrStatus", "No words were heard. Try separating vocals first, or check the original audio.", "err");
      throw new Error("No words were detected.");
    }
    chip("chip-asr", "done", "done");
    status("asrStatus", `Finished: ${S.raw.length} words heard.`, "ok");
    applyLyrics();
    showWorkflowStep("timeline");
  } catch (err) {
    if (err?.name === "AbortError") {
      chip("chip-asr", "wait", "cancelled");
      status("asrStatus", "Transcription cancelled.");
    } else if (!(err && err.message === "No words were detected.")) {
      const message = (err && err.message) || String(err);
      if (S.raw?.length && message.startsWith("Only ")) {
        chip("chip-asr", "err", "lyrics not matched");
        $("useTranscript").hidden = false;
        const suggestion = $("asrLanguage").value === "hindi"
          ? "Check the Romanized lyrics, or use the words heard below."
          : "Try Base or Small, or use the words heard below.";
        status("asrStatus", `Transcription finished, but the lyrics did not match. ${message} ${suggestion}`, "err");
        showWorkflowStep("processing");
      } else {
        chip("chip-asr", "err", "failed");
        status("asrStatus", "Transcription failed: " + message, "err");
      }
    }
    throw err;
  } finally {
    S.asrJob = null;
    $("cancelAsr").hidden = true;
    bar("barAsr", null);
  }
}
$("runAsr").onclick = async () => { setBusy(true); try { await runTranscribe(); } catch (err) { if (err?.name !== "AbortError") console.error("LyricGlyph transcription:", err); } finally { setBusy(false); } };

function useRecognizedTranscript() {
  if (!S.raw?.length) {
    status("asrStatus", "No transcript is available. Transcribe the audio first.", "err");
    $("useTranscript").hidden = true;
    return;
  }
  const result = eventsFromRaw(S.raw, S.duration);
  if (!result.events.length) {
    status("asrStatus", "No editable words were found in the transcript.", "err");
    $("useTranscript").hidden = true;
    return;
  }
  S.events = result.events.map((event) => ({ id: S.nextId++, ...event }));
  S.ver++; S.sel.clear(); clearHistory();
  renderWords(); refreshExport();
  $("useTranscript").hidden = true;
  status("asrStatus", `Using ${result.events.length} words heard. Edit them on the timeline.`, "ok");
  showWorkflowStep("timeline");
}
$("useTranscript").addEventListener("click", useRecognizedTranscript);

function applyLyrics() {
  if (!S.raw) throw new Error("Transcribe first.");
  const lyricsSource = selectLyricsForTiming($("lyricsText").value, $("romanLyrics").value);
  const { words, lineOf } = parseLyricsWithLines(lyricsSource);
  if (!words.length && $("lyricsText").value.trim()) {
    throw new Error("Romanize the original lyrics first, then apply timing to the Romanized lyrics.");
  }
  let events, msg;
  if (words.length) {
    const r = alignLyrics(words, S.raw, S.duration, undefined, {
      phonetic: isIndicWhisperLanguage($("asrLanguage").value),
    });
    events = r.events.map((e, i) => ({ ...e, ln: lineOf[i] }));   // line of the pasted lyrics each word came from
    msg = r.fromLrc
      ? `Little of the singing could be matched, so timings come from the lyrics site's synced lines (${words.length} words). Check them carefully.`
      : `${words.length} lyric words timed: ${r.exact} exact, ${r.approx} approximate, ${r.interpolated} estimated. Orange rows need a look.`;
  } else {
    const r = eventsFromRaw(S.raw, S.duration);
    events = r.events;
    msg = `${events.length} words, exactly as heard.` + (r.dropped.length ? ` ${r.dropped.length} items with no letters were skipped: ${r.dropped.slice(0, 8).join(" ")}` : "");
  }
  S.events = events.map((e) => ({ id: S.nextId++, ...e })); S.ver++; S.sel.clear(); clearHistory();
  $("originalLyrics").value = $("lyricsText").value;
  renderWords();
  status("asrStatus", msg, "ok");
  refreshExport();
}

// ------------------------------------------------------------------ auto pipeline
$("auto").onclick = async () => {
  if (!S.buffer || S.busy) return;
  setBusy(true); bar("bar", -1);
  try {
    if (!$("lyricsText").value.trim()) status("lyrStatus", "No lyrics added. Transcribing the audio.");
    status("autoStatus", "Transcribing audio and timing lyrics...");
    await runTranscribe();
    status("autoStatus", "Done. Review the timeline.", "ok");
    showWorkflowStep("timeline");
  } catch (err) {
    status("autoStatus", "Stopped: " + (err.message || err), "err");
  } finally { bar("bar", null); setBusy(false); }
};

// ------------------------------------------------------------------ single-track word timeline
const timeline = $("timeline");
const timelineScroll = $("timelineScroll");
let timelineScale = 58; // pixels per second; gesture and Alt+wheel control zoom
function timeFromTimelineX(clientX, track) {
  const rect = track.getBoundingClientRect();
  return Math.max(0, Math.min(S.duration, (clientX - rect.left) / timelineScale));
}
function moveTimelineHead(clientX, track) {
  audio.currentTime = timeFromTimelineX(clientX, track);
  tick();
}
function renderTimeline() {
  if (!timeline) return;
  timeline.innerHTML = "";
  if (!S.events.length) { timeline.innerHTML = '<p class="empty">No timeline yet.</p>'; return; }
  const viewportWidth = Math.max(320, timelineScroll?.clientWidth || 900);
  const width = Math.max(viewportWidth, Math.ceil((S.duration || 1) * timelineScale + 40));
  timeline.style.width = width + "px";
  timeline.style.minHeight = "104px";
  const ruler = document.createElement("div"); ruler.className = "timeline-ruler";
  ruler.style.width = width + "px";
  const step = Math.max(1, Math.ceil((S.duration || 30) / 14));
  for (let t = 0; t <= S.duration; t += step) {
    const mark = document.createElement("span"); mark.style.left = (t * timelineScale) + "px"; mark.textContent = fmtClock(t); ruler.appendChild(mark);
  }
  timeline.appendChild(ruler);
  const track = document.createElement("div"); track.className = "timeline-track timeline-single-track";
  track.style.width = width + "px";
  track.style.height = "64px";
  track.addEventListener("pointerdown", e => {
    if (e.target.closest(".timeline-word, .timeline-playhead-handle")) return;
    moveTimelineHead(e.clientX, track);
  });
  const playhead = document.createElement("div"); playhead.className = "timeline-playhead";
  playhead.style.left = `${Math.max(0, Math.min(width, (audio.currentTime || 0) * timelineScale))}px`;
  const headHandle = document.createElement("button"); headHandle.type = "button"; headHandle.className = "timeline-playhead-handle";
  headHandle.setAttribute("aria-label", "Drag playback position"); headHandle.title = "Drag to move playback position";
  headHandle.addEventListener("pointerdown", e => {
    e.preventDefault(); e.stopPropagation(); headHandle.setPointerCapture(e.pointerId);
    const move = ev => { ev.preventDefault(); moveTimelineHead(ev.clientX, track); playhead.style.left = `${audio.currentTime * timelineScale}px`; headHandle.style.left = `${audio.currentTime * timelineScale}px`; };
    const up = () => { headHandle.removeEventListener("pointermove", move); headHandle.removeEventListener("pointerup", up); };
    headHandle.addEventListener("pointermove", move); headHandle.addEventListener("pointerup", up, { once: true });
  });
  headHandle.style.left = playhead.style.left;
  track.append(playhead, headHandle);

  const events = sortedEvents();
  const lineStarts = new Set(getLines().first);
  events.forEach((ev, i) => {
    const block = document.createElement("button"); block.type = "button"; block.className = "timeline-word";
    const wc = parseColor(ev.color); block.classList.toggle("colored", !!wc); if (wc) block.style.setProperty("--wc", toHex(wc));
    block.classList.toggle("line-start", lineStarts.has(i));
    block.textContent = ev.text; block.dataset.id = ev.id;
    block.style.left = Math.max(0, ev.time * timelineScale) + "px";
    const next = events[i + 1];
    const gap = next ? Math.max(0.32, next.time - ev.time) : 0.8;
    const clipWidth = Math.max(34, Math.min(150, Math.max(ev.text.length * 7 + 18, gap * timelineScale * 0.88)));
    block.style.width = clipWidth + "px";
    block.classList.toggle("unc", !!ev.uncertain); block.classList.toggle("selected", S.sel.has(ev.id)); block.classList.toggle("emphasized", !!ev.emphasis);
    block.title = `${ev.text} — ${ev.time.toFixed(2)}s. Drag to retime.`;
    block.addEventListener("click", e => { if (!block.dataset.dragged) { select(ev.id, e.shiftKey ? "range" : e.ctrlKey || e.metaKey ? "toggle" : "one"); audio.currentTime = ev.time; tick(); } });
    block.addEventListener("pointerdown", e => {
      e.preventDefault(); e.stopPropagation(); block.setPointerCapture(e.pointerId);
      const startX = e.clientX, startTime = ev.time; block.dataset.dragged = "";
      let checkpointed = false;
      const move = ev2 => {
        ev2.preventDefault();
        const delta = (ev2.clientX - startX) / timelineScale;
        if (Math.abs(ev2.clientX - startX) > 3) block.dataset.dragged = "1";
        if (!checkpointed && block.dataset.dragged) { historyCheckpoint(); checkpointed = true; }
        ev.time = Math.max(0, Math.min(S.duration, Math.round((startTime + delta) * 1000) / 1000));
        ev.uncertain = false; ev.note = "";
        block.style.left = (ev.time * timelineScale) + "px";
        block.title = `${ev.text} — ${ev.time.toFixed(2)}s. Drag to retime.`;
        const row = rowOf(ev.id); if (row) row.querySelector(".t").value = ev.time.toFixed(2);
        syncWave();
      };
      const up = () => {
        block.removeEventListener("pointermove", move); block.removeEventListener("pointerup", up);
        if (block.dataset.dragged) { S.ver++; repaint(); block.dataset.dragged = "1"; setTimeout(() => { block.dataset.dragged = ""; }, 80); }
      };
      block.addEventListener("pointermove", move); block.addEventListener("pointerup", up, { once: true });
    });
    track.appendChild(block);
  });
  timeline.appendChild(track);
  timeline._track = track; timeline._playhead = playhead; timeline._headHandle = headHandle;
}
function zoomTimeline(factor, anchorTime = audio.currentTime, anchorClientX = null) {
  if (!timelineScroll) return;
  const oldScale = timelineScale;
  const rect = timelineScroll.getBoundingClientRect();
  const localX = anchorClientX == null ? rect.width / 2 : anchorClientX - rect.left;
  const anchor = Math.max(0, Math.min(S.duration || 0, anchorTime));
  timelineScale = Math.max(12, Math.min(260, timelineScale * factor));
  renderTimeline();
  timelineScroll.scrollLeft = Math.max(0, anchor * timelineScale - localX);
}
// Desktop: hold Alt and use the wheel over the timeline to zoom around the pointer.
timelineScroll?.addEventListener("wheel", e => {
  if (e.altKey) {
    e.preventDefault();
    const rect = timelineScroll.getBoundingClientRect();
    const localX = e.clientX - rect.left + timelineScroll.scrollLeft;
    const anchorTime = localX / timelineScale;
    zoomTimeline(e.deltaY < 0 ? 1.12 : 1 / 1.12, anchorTime, e.clientX);
    return;
  }
  // Standard wheel/trackpad navigation scrolls the timeline horizontally.
  const delta = e.shiftKey ? (e.deltaY || e.deltaX) : (Math.abs(e.deltaX) > 0 ? e.deltaX : 0);
  if (delta && timelineScroll.scrollWidth > timelineScroll.clientWidth) {
    e.preventDefault();
    timelineScroll.scrollLeft += delta;
  }
}, { passive: false });
// Mobile: one finger pans horizontally; two fingers pinch-zoom around their midpoint.
const timelinePointers = new Map();
let timelineGesture = null;
const pointerDistance = () => { const pts = [...timelinePointers.values()]; return Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y); };
timelineScroll?.addEventListener("pointerdown", e => {
  if (e.pointerType !== "touch" || e.target.closest(".timeline-word, .timeline-playhead-handle")) return;
  timelineScroll.setPointerCapture?.(e.pointerId);
  timelinePointers.set(e.pointerId, { x: e.clientX, y: e.clientY, lastX: e.clientX });
  if (timelinePointers.size === 1) timelineGesture = { type: "pan", scrollLeft: timelineScroll.scrollLeft };
  if (timelinePointers.size === 2) {
    const pts = [...timelinePointers.values()];
    const midX = (pts[0].x + pts[1].x) / 2;
    const rect = timelineScroll.getBoundingClientRect();
    const anchorX = midX - rect.left + timelineScroll.scrollLeft;
    timelineGesture = { type: "pinch", distance: pointerDistance(), scale: timelineScale, anchorTime: anchorX / timelineScale, midX };
  }
});
timelineScroll?.addEventListener("pointermove", e => {
  const point = timelinePointers.get(e.pointerId); if (!point) return;
  point.x = e.clientX; point.y = e.clientY;
  if (timelinePointers.size === 1 && timelineGesture?.type === "pan") {
    timelineScroll.scrollLeft -= e.clientX - point.lastX; point.lastX = e.clientX;
  } else if (timelinePointers.size === 2 && timelineGesture?.type === "pinch") {
    const distance = pointerDistance();
    const factor = distance / Math.max(1, timelineGesture.distance);
    const nextScale = Math.max(12, Math.min(260, timelineGesture.scale * factor));
    if (Math.abs(nextScale - timelineScale) > 0.5) {
      timelineScale = nextScale; renderTimeline();
      const rect = timelineScroll.getBoundingClientRect();
      timelineScroll.scrollLeft = Math.max(0, timelineGesture.anchorTime * timelineScale - (timelineGesture.midX - rect.left));
    }
  }
});
const endTimelinePointer = e => { timelinePointers.delete(e.pointerId); if (!timelinePointers.size) timelineGesture = null; else if (timelinePointers.size === 1) { const p = [...timelinePointers.values()][0]; p.lastX = p.x; timelineGesture = { type: "pan" }; } };
timelineScroll?.addEventListener("pointerup", endTimelinePointer);
timelineScroll?.addEventListener("pointercancel", endTimelinePointer);
$("timelineZoomFit")?.addEventListener("click", () => { timelineScale = Math.max(12, Math.min(100, (timelineScroll?.clientWidth || 900) / Math.max(10, S.duration))); renderTimeline(); if (timelineScroll) timelineScroll.scrollLeft = 0; });
$("timelineBack")?.addEventListener("click", () => { audio.currentTime = Math.max(0, audio.currentTime - 0.5); tick(); });
$("timelineForward")?.addEventListener("click", () => { audio.currentTime = Math.min(S.duration, audio.currentTime + 0.5); tick(); });
$("timelinePlayPause")?.addEventListener("click", togglePlay);

// ------------------------------------------------------------------ word list
const list = $("list");
function renderWords() {
  list.innerHTML = "";
  if (!S.events.length) {
    list.innerHTML = '<p class="empty">No words yet.</p>';
  } else {
    const frag = document.createDocumentFragment();
    sortedEvents().forEach((e, i) => {
      const row = document.createElement("div");
      row.className = "row"; row.classList.toggle("emphasized", !!e.emphasis); row.dataset.id = e.id; row.setAttribute("role", "listitem");
      row.innerHTML = '<button class="idx" tabindex="-1"></button><input class="t" inputmode="decimal" aria-label="Time in seconds"><input class="w" autocapitalize="none" autocomplete="off" spellcheck="false" aria-label="Word">';
      row.querySelector(".idx").textContent = i + 1;
      row.querySelector(".t").value = e.time.toFixed(2);
      row.querySelector(".w").value = e.text;
      frag.appendChild(row);
      paintRow(row, e);
    });
    list.appendChild(frag);
  }
  lastCurId = null; lastLineSig = ""; lastPreviewKey = "";
  if (S.events.length) paintLines();
  renderTimeline();
  refreshWordsUi(); syncWave(); tick();
}
function paintRow(row, e) {
  row.classList.toggle("unc", !!e.uncertain);
  row.classList.toggle("emphasized", !!e.emphasis);
  const wc = parseColor(e.color); row.classList.toggle("colored", !!wc); if (wc) row.style.setProperty("--wc", toHex(wc)); else row.style.removeProperty("--wc");
  row.classList.toggle("sel", S.sel.has(e.id));
  let note = row.querySelector(".note");
  if (e.uncertain && e.note) {
    if (!note) { note = document.createElement("span"); note.className = "note"; row.appendChild(note); }
    note.textContent = e.note;
  } else if (note) note.remove();
}
function rowOf(id) { return list.querySelector(`.row[data-id="${id}"]`); }
function evOf(id) { return S.events.find((e) => e.id === id); }
function syncWave() { wave.setEvents(sortedEvents(), S.sel); }
// "Line N" markers between words, so line breaks are visible while editing.
let lastLineSig = "";
function paintLines() {
  const lines = getLines(), L = sortedEvents();
  const sig = `${S.ver}|${lines.first.join(",")}|${list.querySelectorAll(".row").length}`;
  if (sig === lastLineSig) return;
  lastLineSig = sig;
  for (const h of list.querySelectorAll(".line-head")) h.remove();
  const lineById = new Map(L.map((e, i) => [e.id, lines.lineOf[i]]));
  let prev = -1;
  for (const row of list.querySelectorAll(".row")) {
    const ln = lineById.get(Number(row.dataset.id));
    if (ln !== prev) { const h = document.createElement("div"); h.className = "line-head"; h.textContent = `Line ${ln + 1}`; list.insertBefore(h, row); prev = ln; }
  }
}
function repaint() { renderTimeline(); for (const row of list.querySelectorAll(".row")) paintRow(row, evOf(Number(row.dataset.id))); paintLines(); syncWave(); refreshWordsUi(); persistProjectSoon(); }
function refreshWordsUi() {
  const has = S.events.length > 0, sel = S.sel.size > 0;
  $("count").textContent = `${S.events.length} words` + (S.events.some((e) => e.uncertain) ? `, ${S.events.filter((e) => e.uncertain).length} to check` : "");
  const on = !!S.buffer;
  $("saveCurrentSong").disabled = !(S.file || S.manualMixBuffer) || !S.events.length;
  $("addWord").disabled = !on;
  for (const id of ["setTime", "minus", "plus", "del"]) $(id).disabled = !sel;
  $("reviewed").disabled = !sel;
  for (const id of ["toggleEmphasis", "lineStart", "lineJoin", "clearColor", "wordColor"]) $(id).disabled = !sel;
  for (const b of $("wordPalette").children) b.disabled = !sel;
  const removeEmphasis = sel && S.events.filter(e => S.sel.has(e.id)).every(e => e.emphasis);
  const emphasisLabel = removeEmphasis ? "Remove emphasis from selected words" : "Emphasize selected words";
  $("toggleEmphasis").title = emphasisLabel;
  $("toggleEmphasis").setAttribute("aria-label", emphasisLabel);
  $("nextUnc").disabled = !S.events.some((e) => e.uncertain); $("sort").disabled = !has;
  const autoEmphasisActive = S.events.some((event) => event.emphasis && event.emphasisSource === "auto");
  $("autoEmphasis").disabled = !has;
  $("autoEmphasis").classList.toggle("active", autoEmphasisActive);
  $("autoEmphasis").setAttribute("aria-pressed", String(autoEmphasisActive));
  $("autoEmphasis").title = autoEmphasisActive ? "Remove auto emphasis" : "Apply auto emphasis";
  $("autoEmphasis").setAttribute("aria-label", autoEmphasisActive ? "Remove auto emphasis" : "Apply auto emphasis");
  refreshHistoryButtons();
  refreshExport();
}
function select(id, mode) {
  if (mode === "one") { S.sel.clear(); S.sel.add(id); S.anchor = id; }
  else if (mode === "toggle") { S.sel.has(id) ? S.sel.delete(id) : S.sel.add(id); S.anchor = id; }
  else if (mode === "range" && S.anchor != null) {
    const ids = sortedEvents().map((e) => e.id), a = ids.indexOf(S.anchor), b = ids.indexOf(id);
    S.sel.clear(); for (let i = Math.min(a, b); i <= Math.max(a, b); i++) S.sel.add(ids[i]);
  } else { S.sel.clear(); S.sel.add(id); S.anchor = id; }
  repaint();
}
list.addEventListener("click", (e) => {
  const row = e.target.closest(".row"); if (!row) return;
  const id = Number(row.dataset.id);
  if (e.target.tagName === "INPUT") return;              // focusin handles it
  select(id, e.shiftKey ? "range" : e.ctrlKey || e.metaKey ? "toggle" : "one");
});
list.addEventListener("focusin", (e) => {
  const row = e.target.closest(".row"); if (!row || e.target.tagName !== "INPUT") return;
  const id = Number(row.dataset.id);
  if (!(S.sel.size === 1 && S.sel.has(id))) select(id, "one");
});
list.addEventListener("dblclick", (e) => {
  if (!e.target.classList.contains("idx")) return;
  const ev = evOf(Number(e.target.closest(".row").dataset.id)); if (ev) playFrom(ev.time);
});
list.addEventListener("change", (e) => {
  const row = e.target.closest(".row"); if (!row) return;
  const ev = evOf(Number(row.dataset.id)); if (!ev) return;
  if (e.target.classList.contains("t")) {
    let time;
    try { time = Math.min(parseTime(e.target.value), S.duration); }
    catch { toast("Time must be seconds like 12.5 or minutes like 1:02.50"); }
    if (Number.isFinite(time) && time !== ev.time) {
      historyCheckpoint();
      ev.time = time; ev.uncertain = false; ev.note = "";
    }
    e.target.value = ev.time.toFixed(2);
    if (Number.isFinite(time)) { S.ver++; repaint(); }
  } else if (e.target.classList.contains("w")) {
    const toks = normalizeText(e.target.value);
    if (!toks.length) { toast("A word needs at least one letter or number (a-z, 0-9)."); e.target.value = ev.text; return; }
    if (toks.length === 1 && toks[0] === ev.text) return;
    historyCheckpoint();
    ev.text = toks[0]; ev.uncertain = false; ev.note = "";
    if (toks.length > 1) {                                  // "well-known" -> two words, spread over the gap
      const L = sortedEvents(), nxt = L[L.indexOf(ev) + 1];
      const gap = Math.min(Math.max(0, (nxt?.time ?? S.duration) - ev.time), toks.length * 0.5);
      const at = S.events.indexOf(ev);
      const extra = toks.slice(1).map((t, i) => ({ id: S.nextId++, time: Math.min(S.duration, Math.round((ev.time + ((i + 1) * gap) / toks.length) * 1000) / 1000), text: t, uncertain: false, note: "" }));
      S.events.splice(at + 1, 0, ...extra);
      S.events = sortEvents(S.events);
      S.ver++; renderWords(); return;
    }
    S.ver++; repaint();
  }
});
list.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && e.target.matches(".row input")) { e.preventDefault(); e.target.blur(); }
  else if (e.key === "Escape" && e.target.matches(".row input")) {
    const row = e.target.closest(".row"), event = evOf(Number(row?.dataset.id));
    if (event) e.target.value = e.target.classList.contains("t") ? event.time.toFixed(2) : event.text;
    e.target.blur();
  }
});

function playFrom(t) { S.region = null; wave.setRegion(null); audio.currentTime = Math.max(0, t); audio.play(); }
function selectedSorted() { return sortedEvents().filter((e) => S.sel.has(e.id)); }
$("addWord").onclick = () => {
  const t = audio.currentTime || 0;
  const text = window.prompt(`Word to add at ${t.toFixed(2)}s (letters and numbers only):`, "");
  if (text === null) return;
  const toks = normalizeText(text); if (!toks.length) { toast("Nothing to add - use letters a-z or numbers."); return; }
  const added = toks.map((w, i) => ({ id: S.nextId++, time: Math.round((t + i * 0.25) * 1000) / 1000, text: w, uncertain: false, note: "" }));
  historyCheckpoint();
  S.events.push(...added); S.events = sortEvents(S.events); S.ver++;
  S.sel = new Set(added.map((a) => a.id)); renderWords(); repaint();
  const row = rowOf(added[0].id); if (row) keepVisible(row);
};
$("setTime").onclick = () => {
  const s = selectedSorted(); if (!s.length) return;
  const d = (audio.currentTime || 0) - s[0].time;
  if (d === 0) return;
  historyCheckpoint();
  for (const e of s) { e.time = Math.max(0, Math.min(S.duration, Math.round((e.time + d) * 1000) / 1000)); e.uncertain = false; e.note = ""; }
  refreshTimes();
};
function nudge(d) {
  const s = selectedSorted(); if (!s.length) return;
  if (!s.some((event) => Math.max(0, Math.min(S.duration, Math.round((event.time + d) * 1000) / 1000)) !== event.time)) return;
  historyCheckpoint();
  for (const e of s) { e.time = Math.max(0, Math.min(S.duration, Math.round((e.time + d) * 1000) / 1000)); e.uncertain = false; e.note = ""; }
  refreshTimes(); playFrom(s[0].time - 0.15);
}
$("minus").onclick = () => nudge(-NUDGE); $("plus").onclick = () => nudge(NUDGE);
function refreshTimes() {
  S.ver++;
  for (const row of list.querySelectorAll(".row")) { const e = evOf(Number(row.dataset.id)); if (e) row.querySelector(".t").value = e.time.toFixed(2); }
  repaint();
}
$("del").onclick = () => {
  if (!S.sel.size) return;
  historyCheckpoint();
  S.events = S.events.filter((e) => !S.sel.has(e.id)); S.sel.clear(); S.ver++; renderWords();
};
$("undo").onclick = undo;
$("redo").onclick = redo;
$("sort").onclick = () => { historyCheckpoint(); S.events = sortEvents(S.events); S.ver++; renderWords(); toast("Sorted by time."); };
$("reviewed").onclick = () => {
  const events = selectedEvents();
  if (!events.some((event) => event.uncertain || event.note)) return;
  historyCheckpoint();
  for (const e of events) { e.uncertain = false; e.note = ""; }
  repaint();
};
// ---- style the selected words: emphasis, own color, line breaks (written to the song file on export)
$("autoEmphasis").addEventListener("click", () => {
  if (!S.events.length) return;
  const events = sortedEvents(), lineInfo = computeLines(events);
  const result = toggleAutoEmphasis(events, lineInfo.lineOf);
  if (!result.changed) { toast("No strong line-ending words found to emphasize."); return; }
  historyCheckpoint();
  S.events = result.events;
  S.ver++; repaint();
  toast(result.active
    ? `Auto emphasis marked ${result.count} words. Click again to remove it.`
    : "Auto emphasis removed. Manual emphasis was kept.");
});
const selectedEvents = () => S.events.filter((e) => S.sel.has(e.id));
$("toggleEmphasis").onclick = () => {
  const sel = selectedEvents(); if (!sel.length) return;
  const clear = sel.every((e) => e.emphasis);
  historyCheckpoint();
  for (const e of sel) { if (clear) { delete e.emphasis; delete e.emphasisSource; } else { e.emphasis = true; e.emphasisSource = "manual"; } }
  S.ver++; repaint();
};
function applyWordColor(hex) {
  const rgb = parseColor(hex), sel = selectedEvents();
  if (!rgb || !sel.length) { if (!sel.length) toast("Select one or more words first."); return; }
  if (sel.every((event) => event.color === toHex(rgb))) return;
  historyCheckpoint();
  for (const e of sel) e.color = toHex(rgb);
  S.ver++; repaint();
}
$("wordColor").addEventListener("change", (e) => applyWordColor(e.target.value));
$("clearColor").onclick = () => {
  const sel = selectedEvents();
  if (!sel.some((event) => event.color)) return;
  historyCheckpoint();
  for (const e of sel) delete e.color;
  S.ver++; repaint();
};
function setLineBreak(kind) {
  const sel = selectedSorted(); if (!sel.length) return;
  const first = sortedEvents()[0];
  if (!sel.some((event) => event !== first && event.brk !== kind)) return;
  historyCheckpoint();
  for (const e of sel) { if (e === first) continue; e.brk = kind; }
  S.ver++; repaint();
  toast(kind === "start" ? "Line break added." : "Joined with the previous line.");
}
$("lineStart").onclick = () => setLineBreak("start");
$("lineJoin").onclick = () => setLineBreak("join");
$("nextUnc").onclick = () => {
  const L = sortedEvents(), unc = L.filter((e) => e.uncertain); if (!unc.length) return;
  const cur = selectedSorted()[0], from = cur ? L.indexOf(cur) : -1;
  const nxt = L.slice(from + 1).find((e) => e.uncertain) || unc[0];
  select(nxt.id, "one");
  const row = rowOf(nxt.id); if (row) keepVisible(row);
  audio.currentTime = Math.max(0, nxt.time - 0.5); tick();
  wave.start = wave.clampStart(nxt.time - wave.span / 2); wave.draw();
};

// ------------------------------------------------------------------ export
$("title").addEventListener("input", () => { if (!$("expTitle").value || !$("expTitle").dataset.userEdited) $("expTitle").value = $("title").value; refreshExport(); });
$("artist").addEventListener("input", () => persistProjectSoon());
$("expTitle").oninput = () => { $("expTitle").dataset.userEdited = "1"; if (!S.nameTouched) $("expName").value = sanitizeSongKey($("expTitle").value) + ".js"; refreshExport(); };
$("expName").oninput = () => { S.nameTouched = true; };
let currentJs = null;
function refreshExport() {
  const prob = $("problems"); currentJs = null;
  let js = "";
  try {
    js = renderJs(sortedEvents(), { duration: S.duration, title: $("expTitle").value });
    currentJs = js; prob.hidden = true;
  } catch (e) {
    if (e instanceof ExportError) {
      prob.hidden = !S.events.length && !$("expTitle").value;
      prob.innerHTML = ""; for (const p of e.problems.slice(0, 6)) { const li = document.createElement("li"); li.textContent = p; prob.appendChild(li); }
      if (e.problems.length > 6) { const li = document.createElement("li"); li.textContent = `...and ${e.problems.length - 6} more`; prob.appendChild(li); }
    } else throw e;
  }
  $("preview").value = js;
  $("dlJs").disabled = $("copyJs").disabled = !currentJs;
  renderSummary();
  updateAddonButtons();
}
function renderSummary() {
  const box = $("styleSummary"); box.textContent = "";
  if (!S.events.length) return;
  const s = summarizeEvents(S.events);
  const add = (text, cls) => { const d = document.createElement("div"); d.textContent = text; if (cls) d.className = cls; box.appendChild(d); };
  add(`${s.words} words in ${s.lines} line${s.lines === 1 ? "" : "s"} (line numbers are written to the song file)`);
  add(`${s.emphasized} emphasized` + (s.emphasized ? ` (${s.emphasized - s.emphasizedByAi} manual, ${s.emphasizedByAi} AI)` : "") + ` · ${s.colored} with their own color`);
  if (s.longLines) add(`${s.longLines} line${s.longLines === 1 ? " has" : "s have"} more than 14 words - use "New line here" to split ${s.longLines === 1 ? "it" : "them"} so Line by line stays readable.`, "warn");
  if (S.addon && !S.addon.supportsStyle && (s.emphasized || s.colored)) add("The chosen addon is older than v0.6.0 and will ignore colors and emphasis.", "warn");
}
function describeAddon() {
  const el = $("addonCompatibility"); if (!S.addon) { el.textContent = ""; return; }
  const v = S.addon.version ? S.addon.version.join(".") : "unknown version";
  el.classList.toggle("ok", !!S.addon.supportsStyle);
  el.textContent = S.addon.supportsStyle
    ? `LyricGlyph v${v} detected: line-by-line display, word colors and emphasis are supported. Songs are also registered for the addon's audio channels.`
    : `LyricGlyph v${v} detected. Word colors, emphasis and line-by-line display need v0.6.0 or newer; older versions ignore those fields.`;
}
$("dlJs").onclick = () => {
  if (!currentJs) return;
  try { download(new Blob([currentJs], { type: "text/javascript" }), normalizeFilename($("expName").value)); status("exportStatus", "Saved. Copy it to BehaviorPack/scripts/lyrics/, or use the addon builder below.", "ok"); }
  catch (e) { toast(e.message); }
};
$("copyJs").onclick = async () => { try { await navigator.clipboard.writeText(currentJs); toast("Copied."); } catch { $("preview").select(); toast("Select-all done - press copy."); } };

// ---- addon builder
$("addonFile").onchange = async (e) => {
  const f = e.target.files[0]; if (!f) return;
  try {
    S.addon = await openAddon(window.JSZip, await f.arrayBuffer());
    await importAddonSongs(S.addon);
    $("addonName").textContent = f.name; $("addonBox").hidden = false;
    renderSlots(); describeAddon(); renderSummary(); status("exportStatus", "");
  } catch (err) {
    S.addon = null; $("addonBox").hidden = true;
    status("exportStatus", err instanceof AddonError ? err.message : "Could not read the addon: " + err.message, "err");
  }
};
async function importAddonSongs(addon) {
  if (!S.project) throw new Error("The browser project is not ready yet. Try importing the addon again.");
  if (!addon.sourceId) throw new Error("This addon has no behavior-pack UUID, so its existing songs cannot be tracked safely.");
  const previousSongs = S.project.songs;
  const previousSourceId = S.project.addonSourceId;
  const previousRemoved = S.project.removedAddonSongs;
  const previousLastAdded = S.project.lastAddedSongId;
  const sameAddon = S.project.addonSourceId === addon.sourceId;
  const removed = Array.isArray(S.project.removedAddonSongs) ? S.project.removedAddonSongs : [];
  const existing = S.project.songs.filter(song => song.addonSourceId === addon.sourceId).map(song => ({ ...song }));
  const bySlot = new Map(existing.map(song => [song.addonSlot, song]));
  const imported = [];
  for (const slot of addon.slots) {
    if (slot.free || removed.some(item => item.sourceId === addon.sourceId && item.slot === slot.n)) continue;
    if (!slot.parseable) throw new Error(`Song slot ${String(slot.n).padStart(2, "0")} uses an unsupported lyric format. It cannot be edited safely.`);
    const audioFile = addon.zip.file(`${addon.rp}sounds/songs/${slot.key}.ogg`);
    const audioBlob = audioFile ? new Blob([await audioFile.async("uint8array")], { type: "audio/ogg" }) : null;
    const trackedSong = bySlot.get(slot.n);
    if (trackedSong) {
      if (!trackedSong.audioBlob && audioBlob) {
        trackedSong.audioBlob = audioBlob;
        trackedSong.audioCacheSource = "addon";
        trackedSong.audioName = `${slot.key}.ogg`;
        trackedSong.audioType = "audio/ogg";
        trackedSong.status = "Ready";
        noAudioCache.delete(trackedSong.id);
      }
      continue;
    }
    imported.push({
      id: createProjectId(), title: slot.title || `Song ${String(slot.n).padStart(2, "0")}`,
      artist: slot.artist || "", duration: slot.duration, audioBlob,
      audioName: `${slot.key}.ogg`, audioType: "audio/ogg", events: slot.events.map(event => ({ ...event })),
      lyrics: slot.events.map(event => event.text).join(" "), romanized: "", status: audioBlob ? "Ready" : "Missing addon audio",
      addonSourceId: addon.sourceId, addonSlot: slot.n, audioCacheSource: "addon", updatedAt: Date.now(),
    });
  }
  const currentSongs = [...existing, ...imported];
  if (!sameAddon) currentSongs.sort((a, b) => a.addonSlot - b.addonSlot);
  const otherSongs = S.project.songs.filter(song => song.addonSourceId !== addon.sourceId);
  S.project.songs = sameAddon
    ? [...S.project.songs, ...imported]
    : [...currentSongs, ...otherSongs];
  S.project.addonSourceId = addon.sourceId;
  if (!sameAddon) S.project.removedAddonSongs = removed;
  if (!sameAddon || !S.project.lastAddedSongId || !S.project.songs.some(song => song.id === S.project.lastAddedSongId)) {
    const lastSong = currentSongs.find(song => song.title === addon.lastUpdateTitle)
      || currentSongs.reduce((latest, song) => !latest || song.addonSlot > latest.addonSlot ? song : latest, null);
    if (lastSong) S.project.lastAddedSongId = lastSong.id;
  }
  try { await persistProject(); }
  catch (error) {
    S.project.songs = previousSongs;
    S.project.addonSourceId = previousSourceId;
    S.project.removedAddonSongs = previousRemoved;
    S.project.lastAddedSongId = previousLastAdded;
    renderProjectSongs();
    throw error;
  }
}
function renderSlots() {
  const box = $("slots"); box.querySelectorAll("label").forEach((l) => l.remove());
  const slots = S.addon.slots, firstFree = slots.find((s) => s.free);
  const add = (n, html, checked) => {
    const l = document.createElement("label");
    l.innerHTML = `<input type="radio" name="slot" value="${n}"${checked ? " checked" : ""}><span></span>`;
    l.querySelector("span").innerHTML = html; box.appendChild(l);
  };
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  for (const s of slots) add(s.n, s.free ? `Slot ${String(s.n).padStart(2, "0")} <span class="free">free</span>` : `Slot ${String(s.n).padStart(2, "0")} <span class="used">${esc(s.title || "untitled")} (${s.words} words) - will be replaced</span>`, firstFree ? s === firstFree : false);
  const nn = slots.length + 1;
  add(nn, `Slot ${String(nn).padStart(2, "0")} <span class="free">new slot (added to the addon)</span>`, !firstFree);
  box.onchange = updateAddonButtons;
  updateAddonButtons();
}
function updateAddonButtons() {
  const savedSongs = S.project?.songs || [];
  const hasSongs = savedSongs.some(song => !song.addonSourceId || song.addonSourceId === S.addon?.sourceId);
  const managedPack = !!S.addon && S.project?.addonSourceId === S.addon.sourceId;
  $("buildAddon").disabled = !(S.addon && (hasSongs || managedPack));
  const ok = !!currentJs && !!S.buffer;
  $("dlOgg").disabled = !ok;

}
function isVorbisOgg(u8) {
  if (!looksLikeOgg(u8)) return false;
  const head = new TextDecoder("latin1").decode(u8.subarray(0, 120));
  return head.includes("vorbis");
}
async function getOgg() {
  const p = (f) => bar("barOut", Math.round(f * 100));
  // Manual stem mode always exports the rendered vocal + instrumental mix.
  if (S.manualMixBuffer) {
    status("exportStatus", "Encoding the vocal + instrumental mix to OGG..."); bar("barOut", 0);
    const ch = [];
    for (let i = 0; i < Math.min(2, S.manualMixBuffer.numberOfChannels); i++) ch.push(S.manualMixBuffer.getChannelData(i));
    return encodeOgg(ch, S.manualMixBuffer.sampleRate, p);
  }
  const u8 = new Uint8Array(S.bytes);
  if (isVorbisOgg(u8)) return u8; // unchanged original OGG when no manual stems were imported
  status("exportStatus", "Converting to OGG..."); bar("barOut", 0);
  const ch = []; for (let i = 0; i < S.buffer.numberOfChannels; i++) ch.push(S.buffer.getChannelData(i));
  return encodeOgg(ch.slice(0, 2), S.buffer.sampleRate, p);
}
$("dlOgg").onclick = async () => {
  try {
    const ogg = await getOgg();
    const base = sanitizeSongKey($("expTitle").value);
    download(new Blob([ogg], { type: "audio/ogg" }), base + ".ogg"); status("exportStatus", "Saved the .ogg.", "ok");
  } catch (e) { status("exportStatus", e.message, "err"); } finally { bar("barOut", null); }
};
$("buildAddon").onclick = async () => {
  if (!S.addon) return;
  $("buildAddon").disabled = true;
  try {
    if (S.events.length && (S.file || S.manualMixBuffer)) await saveCurrentSong();
    const managedPack = S.project?.addonSourceId === S.addon.sourceId;
    const songs = (S.project?.songs || []).filter(song => !song.addonSourceId || song.addonSourceId === S.addon.sourceId);
    if (!songs.length && !managedPack) throw new Error("Save at least one complete song with audio and timed words first.");
    const incomplete = songs.find(song => !hasSongAudio(song) || !Array.isArray(song.events) || !song.events.length);
    if (incomplete) throw new Error(`"${incomplete.title}" needs audio and at least one timed lyric before the addon can be exported.`);
    status("exportStatus", `Preparing ${songs.length} song(s)...`); bar("barOut", -1);
    const prepared = [];
    for (let i = 0; i < songs.length; i++) {
      const song = songs[i];
      status("exportStatus", `Preparing audio ${i + 1} of ${songs.length}: ${song.title}`);
      const js = renderJs(song.events, { duration: song.duration, title: song.title, artist: song.artist });
      const ogg = await songToOgg(song, await resolveSongAudioBlob(song));
      prepared.push({ ...song, js, ogg, words: song.events.length });
    }
    const last = songs.find(song => song.id === S.project.lastAddedSongId) || songs[songs.length - 1];
    const result = await installSongs(S.addon, prepared, {
      identity: S.project.identity, lastSong: last, reorderExisting: managedPack,
    });
    S.project.identity = result.identity;
    if (managedPack) {
      const exportedAddon = await openAddon(window.JSZip, result.bytes.buffer.slice(result.bytes.byteOffset, result.bytes.byteOffset + result.bytes.byteLength));
      S.project.addonSourceId = exportedAddon.sourceId;
      const slotsById = new Map(result.assignments.filter(assignment => assignment.id).map(assignment => [assignment.id, assignment.slot]));
      for (const song of S.project.songs) {
        if (song.addonSourceId !== S.addon.sourceId && song.addonSourceId) continue;
        const slot = slotsById.get(song.id);
        if (slot) { song.addonSourceId = exportedAddon.sourceId; song.addonSlot = slot; }
      }
      S.project.removedAddonSongs = (S.project.removedAddonSongs || []).filter(item => item.sourceId !== S.addon.sourceId);
      S.addon = exportedAddon;
    }
    await persistProject();
    download(new Blob([result.bytes], { type: "application/octet-stream" }), "LyricGlyph_Studio_Project.mcaddon");
    status("exportStatus", `Exported ${result.assignments.length} song(s): ${result.assignments.map(x => `slot ${String(x.slot).padStart(2, "0")} — ${x.title}`).join("; ")}. Pack UUIDs are stable for this saved project. Import the .mcaddon into Minecraft to try it.`, "ok");
    renderSlots(); describeAddon();
  } catch (e) { status("exportStatus", e.message || String(e), "err"); }
  finally { bar("barOut", null); updateAddonButtons(); }
};

// ------------------------------------------------------------------ IndexedDB multi-song project
let persistTimer = null;
function persistProjectSoon() {
  if (!S.project || !S.currentSongId) return;
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    const snap = S.currentSongId ? songSnapshot() : null;
    if (snap?.events?.length) {
      const index = S.project.songs.findIndex(song => song.id === snap.id);
      if (index >= 0) S.project.songs[index] = snap;
    }
    persistProject().catch(err => { console.warn(err); $("saveState").textContent = "Storage unavailable"; });
  }, 350);
}
async function persistProject() {
  if (!S.project) return;
  S.project.updatedAt = Date.now();
  await saveProject(projectForStorage(S.project, studioSettings));
  $("saveState").textContent = "Saved locally";
  renderProjectSongs();
  renderSettingsSongs();
}
// What is saved per word (everything the exporter needs, nothing derived).
function plainEvent(e) {
  const o = { time: e.time, text: e.text, uncertain: !!e.uncertain, note: e.note || "" };
  if (e.emphasis) { o.emphasis = true; o.emphasisSource = e.emphasisSource === "ai" ? "ai" : "manual"; }
  if (parseColor(e.color)) o.color = toHex(parseColor(e.color));
  if (Number.isInteger(e.ln)) o.ln = e.ln;
  if (e.brk === "start" || e.brk === "join") o.brk = e.brk;
  return o;
}
function songSnapshot() {
  if (!S.file && !S.manualMixBuffer) return null;
  let audioBlob = S.file;
  let audioName = S.file?.name || `${sanitizeSongKey($("title").value || "song")}.wav`;
  if (S.manualMixBuffer) {
    const channels = [];
    for (let i = 0; i < Math.min(2, S.manualMixBuffer.numberOfChannels); i++) channels.push(S.manualMixBuffer.getChannelData(i));
    audioBlob = encodeWav(channels, S.manualMixBuffer.sampleRate);
  }
  if (!audioBlob) return null;
  const id = S.currentSongId || createProjectId();
  return {
    id, title: $("expTitle").value.trim() || $("title").value.trim() || "Untitled Song",
    artist: $("artist").value.trim(), duration: S.duration, audioBlob, audioName,
    audioType: audioBlob.type || "audio/wav", events: S.events.map(plainEvent),
    lyrics: $("lyricsText").value, romanized: $("romanLyrics").value, status: S.events.length ? "Ready" : "Needs timing",
    addonSourceId: S.sourceAddonId, addonSlot: S.sourceAddonSlot,
    audioCacheSource: noAudioCache.has(id) ? "none" : "edited", updatedAt: Date.now()
  };
}
async function saveCurrentSong() {
  const snap = songSnapshot();
  if (!snap) throw new Error("Import a song or a complete vocal + instrumental pair first.");
  if (!snap.events.length) throw new Error("Generate or apply word timings before saving this song.");
  noAudioCache.delete(snap.id);
  snap.audioCacheSource = "edited";
  const index = S.project.songs.findIndex(song => song.id === snap.id);
  if (index >= 0) S.project.songs[index] = snap;
  else { S.project.songs.push(snap); S.project.lastAddedSongId = snap.id; }
  S.currentSongId = snap.id;
  await persistProject();
  toast(`Saved “${snap.title}” to this project.`);
  return snap;
}
function renderProjectSongs() {
  const host = $("projectSongs"); if (!host || !S.project) return;
  const songs = S.project.songs;
  host.innerHTML = "";
  $("projectCount").textContent = `${songs.length} song${songs.length === 1 ? "" : "s"}`;
  const songCount = S.project.songs.filter(song => !song.addonSourceId || song.addonSourceId === S.addon?.sourceId).length;
  $("exportSongCount").textContent = `${songCount} ${songCount === 1 ? "song" : "songs"} ready to export.`;
  if (!songs.length) host.innerHTML = '<p class="empty compact">No saved songs yet.</p>';
  for (const [index, song] of songs.entries()) {
    const row = document.createElement("div"); row.className = "project-song"; row.classList.toggle("active", song.id === S.currentSongId);
    const meta = document.createElement("div"); meta.className = "project-song-fields";
    const title = document.createElement("input"); title.type = "text"; title.value = song.title; title.setAttribute("aria-label", `Song title for ${song.title}`);
    const artist = document.createElement("input"); artist.type = "text"; artist.value = song.artist || ""; artist.placeholder = "Artist"; artist.setAttribute("aria-label", `Artist for ${song.title}`);
    const detail = document.createElement("small");
    const isCurrentPackSong = song.addonSourceId && song.addonSourceId === S.addon?.sourceId;
    const otherPackSong = !!song.addonSourceId && !isCurrentPackSong;
    const audioCacheSource = song.audioCacheSource || (song.addonSourceId ? "addon" : "edited");
    const audioCacheAllowed = audioCacheSource === "none" ? false : audioCacheSource === "addon" ? studioSettings.cacheAddonAudio : studioSettings.cacheEditedAudio;
    detail.textContent = `${isCurrentPackSong ? `Addon slot ${String(song.addonSlot).padStart(2, "0")}` : otherPackSong ? "Different addon (not exported)" : "Saved song"} · ${song.events?.length || 0} words · ${audioCacheAllowed && song.audioBlob ? "audio cached" : "audio not cached"} · ${song.status || "Saved"}`;
    meta.append(title, artist, detail);
    title.addEventListener("change", () => updateSavedSongMetadata(song.id, { title: title.value }));
    artist.addEventListener("change", () => updateSavedSongMetadata(song.id, { artist: artist.value }));
    const open = document.createElement("button"); open.type = "button"; open.textContent = isCurrentPackSong ? "Edit timeline" : "Open";
    open.disabled = !hasSongAudio(song);
    open.addEventListener("click", () => reopenSong(song.id));
    const moveUp = document.createElement("button");
    moveUp.type = "button"; moveUp.className = "project-song-order"; moveUp.disabled = index === 0;
    moveUp.title = "Move song up"; moveUp.setAttribute("aria-label", `Move ${song.title} up`);
    moveUp.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 14 6-6 6 6"/></svg>';
    moveUp.addEventListener("click", () => moveSavedSong(song.id, -1));
    const moveDown = document.createElement("button");
    moveDown.type = "button"; moveDown.className = "project-song-order"; moveDown.disabled = index === S.project.songs.length - 1;
    moveDown.title = "Move song down"; moveDown.setAttribute("aria-label", `Move ${song.title} down`);
    moveDown.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 10 6 6 6-6"/></svg>';
    moveDown.addEventListener("click", () => moveSavedSong(song.id, 1));
    const remove = document.createElement("button");
    remove.type = "button"; remove.className = "danger project-song-delete";
    remove.title = `Delete saved song ${song.title}`;
    remove.setAttribute("aria-label", `Delete saved song ${song.title}`);
    remove.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M10 11v6m4-6v6M5 7l1 14h12l1-14M9 7V4h6v3"/></svg>';
    remove.addEventListener("click", () => deleteSavedSong(song.id, song.title));
    const actions = document.createElement("div");
    actions.className = "project-song-actions";
    actions.append(moveUp, moveDown, open, remove);
    row.append(meta, actions); host.appendChild(row);
  }
  $("saveCurrentSong").disabled = !(S.file || S.manualMixBuffer) || !S.events.length;
  $("saveCurrentSong").textContent = S.addonEditMode ? "Save addon song edits" : "Save song";
  $("addAnotherSong").hidden = S.addonEditMode;
  updateAddonButtons();
}
function renderSettingsSongs() {
  const host = $("settingsSongList");
  if (!host || !S.project) return;
  host.replaceChildren();
  if (!S.project.songs.length) {
    host.innerHTML = '<p class="empty compact">No saved songs.</p>';
    return;
  }
  for (const song of S.project.songs) {
    const row = document.createElement("div");
    row.className = "settings-song";
    const label = document.createElement("span");
    const source = song.audioCacheSource || (song.addonSourceId ? "addon" : "edited");
    const cached = source !== "none" && (source === "addon" ? studioSettings.cacheAddonAudio : studioSettings.cacheEditedAudio) && !!song.audioBlob;
    label.textContent = `${song.title} · ${cached ? "audio cached" : "audio not cached"}`;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "danger";
    remove.textContent = "Delete audio";
    remove.disabled = !cached;
    remove.setAttribute("aria-label", `Delete cached audio for ${song.title}`);
    remove.addEventListener("click", () => deleteSongAudioCache(song.id));
    row.append(label, remove);
    host.appendChild(row);
  }
}
async function deleteSongAudioCache(songId) {
  if (!S.project) return;
  const previousProject = S.project;
  const result = clearSongAudioCache(S.project, songId);
  if (!result.removed) return;
  S.project = result.project;
  noAudioCache.add(songId);
  try {
    await persistProject();
    renderSettingsSongs();
    toast("Cached song audio deleted. Song words and timing are preserved.");
  } catch (error) {
    S.project = previousProject;
    noAudioCache.delete(songId);
    renderProjectSongs();
    renderSettingsSongs();
    status("cacheStatus", `Could not delete the song audio cache: ${error.message || error}`, "err");
  }
}
function setSettingsPanelOpen(open) {
  $("settingsPanel").hidden = !open;
  $("openSettings").setAttribute("aria-expanded", String(open));
  if (open) $("closeSettings").focus();
  else $("openSettings").focus();
}
async function updateStudioSetting(key, value) {
  const previous = studioSettings[key];
  studioSettings = normalizeSettings({ ...studioSettings, [key]: value });
  persistStudioSettings();
  try {
    await persistProject();
    $("cacheStatus").textContent = "";
    $("cacheStatus").className = "fine";
  } catch (error) {
    studioSettings = normalizeSettings({ ...studioSettings, [key]: previous });
    persistStudioSettings();
    throw error;
  }
  renderSettingsSongs();
}
async function deleteSelectedModelCache() {
  const model = $("modelCacheSelect").value;
  if (model === "all" && !window.confirm("Delete all LyricGlyph AI model files from this browser?")) return;
  try {
    const removed = await clearModelCache(globalThis.caches, model);
    $("cacheStatus").textContent = removed ? `Deleted ${removed} cached model file${removed === 1 ? "" : "s"}.` : "No matching model cache was found.";
    $("cacheStatus").className = "fine";
  } catch (error) {
    $("cacheStatus").textContent = `Could not delete model cache: ${error.message || error}`;
    $("cacheStatus").className = "status err";
  }
}
async function deleteAllLyricGlyphCaches() {
  if (!window.confirm("Delete all LyricGlyph AI model and saved song audio caches? Lyrics, word timing, and project settings will remain.")) return;
  const previousProject = S.project;
  const previousNoCache = new Set(noAudioCache);
  try {
    const modelsRemoved = await clearModelCache(globalThis.caches, "all");
    const result = S.project ? clearSongAudioCache(S.project) : { project: null, removed: 0 };
    if (result.project) {
      S.project = result.project;
      for (const song of S.project.songs) noAudioCache.add(song.id);
      await persistProject();
    }
    renderProjectSongs();
    renderSettingsSongs();
    $("cacheStatus").textContent = `Deleted ${modelsRemoved} model file${modelsRemoved === 1 ? "" : "s"} and ${result.removed} saved song audio cache${result.removed === 1 ? "" : "s"}.`;
    $("cacheStatus").className = "fine";
  } catch (error) {
    S.project = previousProject;
    noAudioCache.clear();
    for (const id of previousNoCache) noAudioCache.add(id);
    renderProjectSongs();
    renderSettingsSongs();
    $("cacheStatus").textContent = `Could not delete all caches: ${error.message || error}`;
    $("cacheStatus").className = "status err";
  }
}
async function deleteAllSongAudioCaches() {
  if (!S.project) return;
  if (!window.confirm("Delete all saved song audio caches? Song names, lyrics, and timing will remain.")) return;
  const previousProject = S.project;
  const previousNoCache = new Set(noAudioCache);
  const result = clearSongAudioCache(S.project);
  S.project = result.project;
  for (const song of S.project.songs) noAudioCache.add(song.id);
  try {
    await persistProject();
    renderSettingsSongs();
    $("cacheStatus").textContent = `Deleted ${result.removed} saved song audio cache${result.removed === 1 ? "" : "s"}.`;
    $("cacheStatus").className = "fine";
  } catch (error) {
    S.project = previousProject;
    noAudioCache.clear();
    for (const id of previousNoCache) noAudioCache.add(id);
    renderProjectSongs();
    renderSettingsSongs();
    $("cacheStatus").textContent = `Could not delete song audio caches: ${error.message || error}`;
    $("cacheStatus").className = "status err";
  }
}
function initSettingsUi() {
  for (const option of MODEL_CACHE_OPTIONS) $("modelCacheSelect").add(new Option(option.label, option.id));
  $("settingReduceMotion").checked = studioSettings.reduceMotion;
  $("settingCacheModels").checked = studioSettings.cacheModels;
  $("settingCacheAddonAudio").checked = studioSettings.cacheAddonAudio;
  $("settingCacheEditedAudio").checked = studioSettings.cacheEditedAudio;
  $("openSettings").addEventListener("click", () => setSettingsPanelOpen(true));
  $("closeSettings").addEventListener("click", () => setSettingsPanelOpen(false));
  $("settingsPanel").addEventListener("click", (event) => {
    if (event.target === $("settingsPanel")) setSettingsPanelOpen(false);
  });
  for (const [id, key] of [
    ["settingReduceMotion", "reduceMotion"], ["settingCacheModels", "cacheModels"],
    ["settingCacheAddonAudio", "cacheAddonAudio"], ["settingCacheEditedAudio", "cacheEditedAudio"],
  ]) {
    $(id).addEventListener("change", () => {
      updateStudioSetting(key, $(id).checked).catch((error) => {
        $(id).checked = studioSettings[key];
        $("cacheStatus").textContent = `Could not save setting: ${error.message || error}`;
        $("cacheStatus").className = "status err";
      });
    });
  }
  $("deleteModelCache").addEventListener("click", deleteSelectedModelCache);
  $("deleteAllCaches").addEventListener("click", deleteAllLyricGlyphCaches);
  $("deleteAllSongCaches").addEventListener("click", deleteAllSongAudioCaches);
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (!$("settingsPanel").hidden) setSettingsPanelOpen(false);
    else if (!$("projectSongsPanel").hidden) setProjectSongsOpen(false);
  });
  if (!globalThis.caches) {
    $("deleteModelCache").disabled = true;
    $("deleteAllCaches").disabled = true;
    $("cacheStatus").textContent = "This browser does not support Cache Storage; model-cache deletion is unavailable.";
  }
}
function setProjectSongsOpen(open) {
  const panel = $("projectSongsPanel");
  panel.hidden = !open;
  $("openProjectSongs").setAttribute("aria-expanded", String(open));
  if (open) $("closeProjectSongs").focus();
  else if (document.body.dataset.workflowStep === "export") $("openProjectSongs").focus();
}
async function openSongFromPanel(id) {
  if (id === S.currentSongId) return;
  try {
    if (S.currentSongId && (S.file || S.manualMixBuffer) && S.events.length) await saveCurrentSong();
    setProjectSongsOpen(false);
    await reopenSong(id);
    renderProjectSongs();
  } catch (error) {
    status("exportStatus", `Could not switch songs: ${error.message || error}`, "err");
  }
}
$("openProjectSongs").addEventListener("click", () => setProjectSongsOpen(true));
$("closeProjectSongs").addEventListener("click", () => setProjectSongsOpen(false));
$("projectSongsPanel").addEventListener("click", (event) => {
  if (event.target === $("projectSongsPanel")) setProjectSongsOpen(false);
});
async function updateSavedSongMetadata(id, patch) {
  const song = S.project?.songs.find(item => item.id === id);
  if (!song) return;
  const previous = { title: song.title, artist: song.artist, updatedAt: song.updatedAt };
  Object.assign(song, patch, { updatedAt: Date.now() });
  if (S.currentSongId === id) {
    $("title").value = song.title;
    $("expTitle").value = song.title;
    $("artist").value = song.artist || "";
    refreshExport();
  }
  try { await persistProject(); }
  catch (error) {
    Object.assign(song, previous);
    renderProjectSongs();
    status("exportStatus", `Could not save song details: ${error.message || error}`, "err");
  }
}
async function moveSavedSong(id, direction) {
  const songs = S.project?.songs;
  if (!songs) return;
  const from = songs.findIndex(song => song.id === id), to = from + direction;
  if (from < 0 || to < 0 || to >= songs.length) return;
  [songs[from], songs[to]] = [songs[to], songs[from]];
  try { await persistProject(); }
  catch (error) {
    [songs[from], songs[to]] = [songs[to], songs[from]];
    renderProjectSongs();
    status("exportStatus", `Could not change song order: ${error.message || error}`, "err");
  }
}
async function deleteSavedSong(id, title) {
  const song = S.project?.songs.find(item => item.id === id);
  if (!S.project || !window.confirm(song?.addonSourceId
    ? `Delete "${title}" from this browser? It will also be removed from the exported addon. This cannot be undone.`
    : `Delete "${title}" from saved songs on this browser? This cannot be undone.`)) return;
  clearTimeout(persistTimer);
  persistTimer = null;
  const previousSongs = S.project.songs;
  const previousRemoved = S.project.removedAddonSongs || [];
  const previousLastAdded = S.project.lastAddedSongId;
  const previousMode = S.addonEditMode;
  const previousSourceAddonId = S.sourceAddonId;
  const previousSourceAddonSlot = S.sourceAddonSlot;
  const wasCurrent = S.currentSongId === id;
  const removedSong = song;
  if (removedSong?.addonSourceId && Number.isInteger(removedSong.addonSlot)) {
    S.project.removedAddonSongs = [...previousRemoved, { sourceId: removedSong.addonSourceId, slot: removedSong.addonSlot }];
  }
  S.project = removeSongFromProject(S.project, id);
  if (S.project.lastAddedSongId === id) {
    S.project.lastAddedSongId = [...S.project.songs].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0]?.id || null;
  }
  if (wasCurrent) {
    S.currentSongId = null; S.sourceAddonSlot = null; S.sourceAddonId = null; S.addonEditMode = false;
    syncAddonEditModeUi();
  }
  try {
    await persistProject();
    toast(wasCurrent
      ? `Deleted "${title}". Your open edits are still in the editor but are no longer saved.`
      : removedSong?.addonSourceId
        ? `Deleted "${title}" from this browser and queued it for removal from the addon.`
        : `Deleted "${title}" from this browser.`);
  } catch (error) {
    S.project.songs = previousSongs;
    S.project.removedAddonSongs = previousRemoved;
    S.project.lastAddedSongId = previousLastAdded;
    S.addonEditMode = previousMode; S.sourceAddonId = previousSourceAddonId; S.sourceAddonSlot = previousSourceAddonSlot;
    syncAddonEditModeUi();
    if (wasCurrent) S.currentSongId = id;
    renderProjectSongs();
    toast(`Could not delete "${title}": ${error.message || error}`);
  }
}
function hasSongAudio(song) {
  return !!song.audioBlob || (!!S.addon && song.addonSourceId === S.addon.sourceId && Number.isInteger(song.addonSlot)
    && !!S.addon.slots.find(slot => slot.n === song.addonSlot && !slot.free)?.key);
}
async function resolveSongAudioBlob(song) {
  if (song.audioBlob) return song.audioBlob;
  const slot = S.addon?.sourceId === song.addonSourceId && S.addon.slots.find(item => item.n === song.addonSlot && !item.free);
  if (!slot || !S.addon) throw new Error("This song's audio is not cached. Re-import its addon to restore the original audio.");
  const audioFile = S.addon.zip.file(`${S.addon.rp}sounds/songs/${slot.key}.ogg`);
  if (!audioFile) throw new Error(`The addon is missing audio for "${song.title}".`);
  return new Blob([await audioFile.async("uint8array")], { type: "audio/ogg" });
}
async function reopenSong(id) {
  const song = S.project.songs.find(s => s.id === id); if (!song) return;
  try {
    const audioBlob = await resolveSongAudioBlob(song);
    const file = new File([audioBlob], song.audioName || `${song.title}.wav`, { type: song.audioType || audioBlob.type || "audio/wav" });
    await loadFile(file);
    S.currentSongId = song.id;
    S.sourceAddonSlot = Number.isInteger(song.addonSlot) ? song.addonSlot : null;
    S.sourceAddonId = song.addonSourceId || null;
    S.addonEditMode = !!S.sourceAddonId;
    $("title").value = song.title; $("expTitle").value = song.title; $("artist").value = song.artist || "";
    $("lyricsText").value = song.lyrics || ""; $("originalLyrics").value = song.lyrics || ""; $("romanLyrics").value = song.romanized || "";
    S.events = (song.events || []).map(e => ({ id: S.nextId++, ...e })); S.ver++; S.sel.clear(); clearHistory(); renderWords(); refreshExport(); renderProjectSongs();
    showWorkflowStep(S.addonEditMode ? "timeline" : "lyrics");
    toast(`Opened “${song.title}”.`);
  } catch (err) { status("exportStatus", `Could not reopen ${song.title}: ${err.message}`, "err"); }
}
async function songToOgg(song, audioBlob) {
  const bytes = new Uint8Array(await audioBlob.arrayBuffer());
  if (isVorbisOgg(bytes)) return bytes;
  const file = new File([audioBlob], song.audioName || "song.audio", { type: song.audioType || audioBlob.type });
  const decoded = await decodeFile(file);
  const channels = [];
  for (let i = 0; i < Math.min(2, decoded.buffer.numberOfChannels); i++) channels.push(decoded.buffer.getChannelData(i));
  return encodeOgg(channels, decoded.buffer.sampleRate, fraction => bar("barOut", Math.round(fraction * 100)));
}
$("saveCurrentSong").addEventListener("click", () => saveCurrentSong().catch(e => status("exportStatus", e.message, "err")));
async function startAnotherSong() {
  try {
    if ((S.file || S.manualMixBuffer) && S.events.length) await saveCurrentSong();
    resetSong();
    Object.assign(S, { file: null, bytes: null, buffer: null, duration: 0, stereo: null, mono22: null, currentSongId: null, nameTouched: false, vocalFile: null, instrumentalFile: null });
    audio.removeAttribute("src"); audio.load();
    wave.setData([], 1, 0);
    for (const id of ["play", "stop", "auto", "separateVocals", "clearManualStems"]) $(id).disabled = true;
    $("file").value = ""; $("title").value = ""; $("artist").value = ""; $("expTitle").value = ""; $("expName").value = "song.js";
    $("dropMain").textContent = "Choose original song"; $("dropHint").textContent = "OGG, MP3, WAV, FLAC, M4A";
    status("autoStatus", "Ready for another song. Import its vocal and instrumental files.", "ok");
    renderProjectSongs();
    showWorkflowStep("audio");
  } catch (err) {
    status("exportStatus", err.message || String(err), "err");
  }
}
$("addAnotherSong").addEventListener("click", startAnotherSong);
$("lyricsText").addEventListener("input", () => { $("originalLyrics").value = $("lyricsText").value; persistProjectSoon(); });
$("romanLyrics").addEventListener("input", persistProjectSoon);
$("title").addEventListener("change", persistProjectSoon);
$("title").addEventListener("input", persistProjectSoon);
$("expTitle").addEventListener("change", persistProjectSoon);
async function initProject() {
  try {
    const existing = await listProjects();
    const id = store.get("projectId", "");
    S.project = existing.find(p => p.id === id) || existing.sort((a,b) => b.updatedAt - a.updatedAt)[0] || makeProject();
    store.set("projectId", S.project.id);
    await persistProject();
    renderProjectSongs(); $("saveState").textContent = "Local project ready";
  } catch (err) {
    $("saveState").textContent = "IndexedDB unavailable";
    console.warn("LyricGlyph project storage:", err);
  }
}

// ------------------------------------------------------------------ page-by-page studio navigation
// Keep the editor mounted only on the Timeline page. The word editor lives
// beside the preview there; all other workflow pages use a focused form.
const wordsCard = document.getElementById("card-words");
const editorStage = document.querySelector(".stage");
if (wordsCard && editorStage && wordsCard.parentElement !== editorStage) editorStage.appendChild(wordsCard);
const lookCard = document.getElementById("card-look");
if (lookCard && lookCard.parentElement !== document.body) document.body.appendChild(lookCard);

const WORKFLOW_STEPS = {
  audio: ["card-song", "card-local-audio"],
  lyrics: ["card-lyr"],
  roman: ["card-roman"],
  processing: ["card-asr"],
  timeline: ["card-player", "card-words"],
  export: ["card-export"]
};
function syncAddonEditModeUi() {
  document.querySelectorAll(".step-tab").forEach(tab => {
    tab.disabled = !!S.addonEditMode && !["timeline", "export"].includes(tab.dataset.step);
  });
  $("addonEditNotice").hidden = !S.addonEditMode;
  $("addAnotherSong").hidden = !!S.addonEditMode;
  $("saveCurrentSong").textContent = S.addonEditMode ? "Save addon song edits" : "Save song";
}
function showWorkflowStep(step) {
  if (!WORKFLOW_STEPS[step]) return;
  if (S.addonEditMode && !["timeline", "export"].includes(step)) return;
  syncAddonEditModeUi();
  document.body.dataset.workflowStep = step;
  const visible = new Set(WORKFLOW_STEPS[step]);
  for (const id of Object.values(WORKFLOW_STEPS).flat()) {
    const el = document.getElementById(id);
    if (el) el.hidden = !visible.has(id);
  }
  document.querySelectorAll(".step-tab").forEach(tab => {
    const active = tab.dataset.step === step;
    tab.classList.toggle("active", active);
    if (active) tab.setAttribute("aria-current", "step"); else tab.removeAttribute("aria-current");
  });
  if (step === "timeline") {
    timelineScale = Math.max(5, Math.min(100, ((timelineScroll?.clientWidth || 900) - 36) / Math.max(1, S.duration || 1)));
    renderTimeline(); renderWords();
  } else if (step !== "export" && !$("projectSongsPanel").hidden) {
    setProjectSongsOpen(false);
  }
  if (step === "export") { renderProjectSongs(); refreshExport(); }
  window.scrollTo?.({ top: 0 });
}
document.querySelectorAll(".step-tab").forEach(tab => tab.addEventListener("click", () => showWorkflowStep(tab.dataset.step)));
$("lyricsContinue").addEventListener("click", () => showWorkflowStep("roman"));
$("autoRomanize").addEventListener("click", async () => {
  const source = $("originalLyrics").value;
  if (!source.trim()) { status("romanStatus", "Add or apply original lyrics first.", "err"); return; }
  const lang = $("romanLanguage").value, button = $("autoRomanize");
  button.disabled = true; status("romanStatus", "Romanizing…");
  try {
    const result = romanizeLyrics(source, lang, window.Sanscript);
    $("romanLyrics").value = result.text;
    if (result.unsupported.length) {
      status("romanStatus", "Some lines could not be romanized offline and were left unchanged.", "warn");
    } else {
      status("romanStatus", "Done. Review the Romanized lyrics.", "ok");
    }
  } catch (error) { status("romanStatus", error.message || "Local romanization failed.", "err"); }
  finally { button.disabled = false; }
});
$("romanContinue").addEventListener("click", () => showWorkflowStep("processing"));
$("timelineContinue").addEventListener("click", () => showWorkflowStep("export"));

// Keep compact controls accessible without relying on glyph-based button labels.
const controlLabels = {
  addWord: "Add word at playhead", setTime: "Set time to playhead",
  minus: "Move selected word earlier", plus: "Move selected word later",
  autoEmphasis: "Apply or remove auto emphasis",
  nextUnc: "Next uncertain word", reviewed: "Mark reviewed",
  toggleEmphasis: "Emphasize selected words", sort: "Sort by time",   del: "Delete selected (Delete)",
  timelineBack: "Back 0.5 seconds", timelinePlayPause: "Play or pause",
  timelineForward: "Forward 0.5 seconds", timelineZoomFit: "Fit full timeline",
  fit: "Fit waveform"
};
for (const [id, label] of Object.entries(controlLabels)) {
  const el = $(id);
  if (el) { el.title = label; el.setAttribute("aria-label", label); }
}

// ------------------------------------------------------------------ shortcuts + init
document.addEventListener("keydown", (e) => {
  const tag = (e.target.tagName || "").toLowerCase(), typing = tag === "input" || tag === "textarea" || tag === "select" || e.target.isContentEditable;
  if ((e.ctrlKey || e.metaKey) && e.code === "Space") { e.preventDefault(); togglePlay(); }
  else if (e.code === "Space" && !typing && tag !== "button") { e.preventDefault(); togglePlay(); }
  else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "e") { e.preventDefault(); $("dlJs").click(); }
  else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && (!typing || e.target.closest?.(".row"))) {
    e.preventDefault(); e.shiftKey ? redo() : undo();
  }
  else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y" && (!typing || e.target.closest?.(".row"))) {
    e.preventDefault(); redo();
  }
  else if ((e.key === "Delete" || e.key === "Backspace") && !typing && tag !== "button" && S.sel.size) {
    e.preventDefault(); $("del").click();
  }
});
buildLookUi();
initSettingsUi();
refreshExport(); tick();
initProject();
showWorkflowStep("audio");
