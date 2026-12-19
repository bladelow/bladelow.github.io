// Patches a LyricGlyph .mcaddon (a zip holding the behaviour pack + resource pack):
//   song audio  -> <RP>/sounds/songs/song_NN.ogg
//   lyrics file -> <BP>/scripts/lyrics/song_NN.js
// and, when a brand-new slot is needed, registers it in songs_index.js and sound_definitions.json.

const pad = (n) => String(n).padStart(2, "0");
const keyOf = (n) => `song_${pad(n)}`;

export class AddonError extends Error {}

function parseQuotedValue(source, name) {
  const match = source.match(new RegExp(`\\b${name}\\s*:\\s*("(?:\\\\.|[^"\\\\])*")`));
  if (!match) return "";
  try { return JSON.parse(match[1]); }
  catch { return ""; }
}

export function parseSongModule(source) {
  const title = parseQuotedValue(source, "title");
  const artist = parseQuotedValue(source, "artist");
  const durationMatch = source.match(/\bduration\s*:\s*(\d+(?:\.\d+)?)/);
  const duration = durationMatch ? Number(durationMatch[1]) : 0;
  const eventsMatch = source.match(/\bevents\s*:\s*\[([\s\S]*?)\]/);
  if (!eventsMatch) return { title, artist, duration, events: [], parseable: false };

  const events = [];
  const rawEvents = eventsMatch[1].match(/\{\s*time\s*:/g) || [];
  const eventPattern = /\{\s*time\s*:\s*(\d+(?:\.\d+)?)\s*,\s*text\s*:\s*("(?:\\.|[^"\\])*")([^{}]*)\}/g;
  for (const match of eventsMatch[1].matchAll(eventPattern)) {
    let text;
    try { text = JSON.parse(match[2]); }
    catch { continue; }
    if (typeof text !== "string" || !text) continue;

    const time = Number(match[1]);
    if (!Number.isFinite(time) || time < 0) continue;
    const event = { time, text };
    const color = parseQuotedValue(match[3], "color");
    if (/^#[0-9a-f]{6}$/i.test(color)) event.color = color.toUpperCase();
    if (/\bemphasis\s*:\s*true\b/.test(match[3])) {
      event.emphasis = true;
      event.emphasisSource = parseQuotedValue(match[3], "emphasisSource") === "ai" ? "ai" : "manual";
    }
    const lineMatch = match[3].match(/\bline\s*:\s*(\d+)/);
    if (lineMatch) event.ln = Math.max(0, Number(lineMatch[1]) - 1);
    events.push(event);
  }
  return {
    title, artist, duration: Number.isFinite(duration) && duration > 0 ? duration : 0,
    events, parseable: rawEvents.length === events.length,
  };
}

// Addon v0.6.0 plays songs on a selectable audio channel. Every song needs three sound
// definitions: the original (category "music"), ".fx" ("sound") and ".rec" ("record").
// Templates older than that only get the original one.
export function ensureSongDefinitions(defs, n, withChannels) {
  const key = keyOf(n), id = `lyricglyph.song.${key}`, name = `sounds/songs/${key}`;
  defs.sound_definitions = defs.sound_definitions || {};
  const d = defs.sound_definitions;
  if (!d[id]) d[id] = { category: "music", sounds: [{ name, stream: true }] };
  if (withChannels) {
    if (!d[id + ".fx"]) d[id + ".fx"] = { category: "sound", max_distance: 256, sounds: [{ name, stream: true, is3D: false }] };
    if (!d[id + ".rec"]) d[id + ".rec"] = { category: "record", max_distance: 256, sounds: [{ name, stream: true, is3D: false }] };
  }
  return defs;
}

const channelsSupported = (defs) => Object.keys(defs.sound_definitions || {}).some((k) => k.endsWith(".fx"));

/** Version of the behavior pack, e.g. [0, 6, 0]. */
export function addonVersion(manifest) {
  const v = manifest?.header?.version;
  return Array.isArray(v) ? v.map(Number) : null;
}
export const versionAtLeast = (v, min) => { if (!v) return false; for (let i = 0; i < min.length; i++) { if ((v[i] || 0) > min[i]) return true; if ((v[i] || 0) < min[i]) return false; } return true; };
export const STYLE_MIN_VERSION = [0, 6, 0];

function findRoots(zip) {
  let bp = null, rp = null;
  for (const name of Object.keys(zip.files)) {
    if (!name.endsWith("manifest.json") || zip.files[name].dir) continue;
    const root = name.slice(0, name.length - "manifest.json".length);
    zip.__manifests = zip.__manifests || [];
    zip.__manifests.push([root, name]);
  }
  return Promise.all((zip.__manifests || []).map(async ([root, name]) => {
    try {
      const m = JSON.parse(await zip.file(name).async("string"));
      const types = (m.modules || []).map((x) => x.type);
      if (types.includes("script") || types.includes("data")) bp = bp ?? root;
      else if (types.includes("resources")) rp = rp ?? root;
    } catch { /* ignore unreadable manifests */ }
  })).then(() => ({ bp, rp }));
}

export async function openAddon(JSZip, arrayBuffer) {
  let zip;
  try { zip = await JSZip.loadAsync(arrayBuffer); }
  catch { throw new AddonError("This file is not a valid .mcaddon / .zip."); }
  const { bp, rp } = await findRoots(zip);
  if (bp === null || rp === null) throw new AddonError("Could not find both the behaviour pack and the resource pack inside this addon.");
  const slots = [];
  for (let n = 1; n < 500; n++) {
    const jsFile = zip.file(`${bp}scripts/lyrics/${keyOf(n)}.js`);
    if (!jsFile) break;
    const src = await jsFile.async("string");
    const parsed = parseSongModule(src);
    const title = parsed.title;
    const words = parsed.events.length;
    const hasAudio = !!zip.file(`${rp}sounds/songs/${keyOf(n)}.ogg`);
    slots.push({ n, key: keyOf(n), title, artist: parsed.artist, words, hasAudio, free: !title && !words, duration: parsed.duration, events: parsed.events, parseable: parsed.parseable });
  }
  if (!slots.length) throw new AddonError("No song slots (scripts/lyrics/song_NN.js) were found in this addon.");
  const idx = zip.file(`${bp}scripts/songs_index.js`);
  if (!idx) throw new AddonError("scripts/songs_index.js is missing, so new slots cannot be registered.");
  let version = null, sourceId = "", lastUpdateTitle = "";
  try { version = addonVersion(JSON.parse(await zip.file(`${bp}manifest.json`).async("string"))); } catch { /* unreadable manifest */ }
  try {
    const manifest = JSON.parse(await zip.file(`${bp}manifest.json`).async("string"));
    sourceId = manifest.header.uuid || "";
    lastUpdateTitle = String(manifest.header.description || "").match(/^\s*Last update:\s*(.+)\s*$/mi)?.[1]?.trim() || "";
  } catch { /* unreadable manifest */ }
  const defs = JSON.parse((await zip.file(`${rp}sounds/sound_definitions.json`)?.async("string")) || "{}");
  const supportsStyle = versionAtLeast(version, STYLE_MIN_VERSION);
  return { zip, bp, rp, slots, version, sourceId, lastUpdateTitle, supportsStyle, hasChannels: channelsSupported(defs) };
}

function addSlotToIndex(src, n) {
  const k = pad(n);
  const importLine = `import lyrics_${k} from "./lyrics/song_${k}.js";`;
  if (src.includes(importLine)) return src;
  const imports = [...src.matchAll(/^import .*$/gm)];
  if (!imports.length) throw new AddonError("songs_index.js has an unexpected layout (no imports found).");
  const last = imports[imports.length - 1];
  src = src.slice(0, last.index + last[0].length) + "\n" + importLine + src.slice(last.index + last[0].length);
  const m = src.match(/const SLOTS = \[([\s\S]*?)\n\];/);
  if (!m) throw new AddonError("songs_index.js has an unexpected layout (SLOTS list not found).");
  const body = m[1].replace(/\s+$/, "");
  return src.replace(m[0], `const SLOTS = [${body},\n    lyrics_${k}\n];`);
}

/**
 * @param {object} addon result of openAddon
 * @param {{n:number, js:string, ogg:Uint8Array}} song
 * @returns {Promise<Uint8Array>} the patched .mcaddon
 */
export async function installSong(addon, { n, js, ogg }) {
  const { zip, bp, rp, slots } = addon;
  if (!(n >= 1)) throw new AddonError("Pick a slot.");
  if (n > slots.length + 1) throw new AddonError("New slots must be added one after another.");
  zip.file(`${bp}scripts/lyrics/${keyOf(n)}.js`, js);
  zip.file(`${rp}sounds/songs/${keyOf(n)}.ogg`, ogg, { compression: "STORE" });
  const defPath = `${rp}sounds/sound_definitions.json`;
  const defs = JSON.parse(await zip.file(defPath).async("string"));
  if (n > slots.length) {
    const idxPath = `${bp}scripts/songs_index.js`;
    zip.file(idxPath, addSlotToIndex(await zip.file(idxPath).async("string"), n));
  }
  // Register the slot's sounds (new slots, and any slot whose definitions are missing).
  ensureSongDefinitions(defs, n, channelsSupported(defs));
  zip.file(defPath, JSON.stringify(defs, null, 2));
  return zip.generateAsync({ type: "uint8array", compression: "DEFLATE", compressionOptions: { level: 6 } });
}

/** Ogg container check: files must start with "OggS". */
export function looksLikeOgg(u8) {
  return u8.length > 4 && u8[0] === 0x4f && u8[1] === 0x67 && u8[2] === 0x67 && u8[3] === 0x53;
}

function newUuid() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0;
    return (c === "x" ? r : (r & 3 | 8)).toString(16);
  });
}

export function createProjectIdentity(existing = null) {
  if (existing?.bpHeader && existing?.bpData && existing?.bpScript && existing?.rpHeader && existing?.rpResources) return { ...existing };
  return { bpHeader: newUuid(), bpData: newUuid(), bpScript: newUuid(), rpHeader: newUuid(), rpResources: newUuid() };
}

export async function applyProjectIdentity(addon, identity) {
  const ids = createProjectIdentity(identity);
  const bpPath = `${addon.bp}manifest.json`, rpPath = `${addon.rp}manifest.json`;
  const bp = JSON.parse(await addon.zip.file(bpPath).async("string"));
  const rp = JSON.parse(await addon.zip.file(rpPath).async("string"));
  bp.header.uuid = ids.bpHeader;
  rp.header.uuid = ids.rpHeader;
  const bpModules = (bp.modules || []).filter(m => m.type === "data" || m.type === "script");
  const dataModule = bpModules.find(m => m.type === "data");
  const scriptModule = bpModules.find(m => m.type === "script");
  if (dataModule) dataModule.uuid = ids.bpData;
  if (scriptModule) scriptModule.uuid = ids.bpScript;
  const rpModule = (rp.modules || []).find(m => m.type === "resources");
  if (rpModule) rpModule.uuid = ids.rpResources;
  bp.dependencies = (bp.dependencies || []).map(dep => dep.uuid ? { ...dep, uuid: ids.rpHeader } : dep);
  addon.zip.file(bpPath, JSON.stringify(bp, null, 2));
  addon.zip.file(rpPath, JSON.stringify(rp, null, 2));
  return ids;
}

export async function updatePackDescription(addon, lastSong) {
  const songTitle = String(lastSong?.title || "").trim() || "Untitled";
  const description = `LyricGlyph is made by @BladeLow\nLast update: ${songTitle}`;
  for (const path of [`${addon.bp}manifest.json`, `${addon.rp}manifest.json`]) {
    const manifest = JSON.parse(await addon.zip.file(path).async("string"));
    manifest.header = manifest.header || {};
    manifest.header.description = description;
    addon.zip.file(path, JSON.stringify(manifest, null, 2));
  }
}

/** Install several songs in order, using free slots before appending new ones. */
export async function installSongs(addon, songs, { identity = null, lastSong = null, reorderExisting = false } = {}) {
  if (!Array.isArray(songs) || (!songs.length && !reorderExisting)) throw new AddonError("Add at least one saved song before exporting.");
  const used = new Set();
  const free = addon.slots.filter(s => s.free).map(s => s.n);
  let next = addon.slots.length + 1;
  const assignments = [];
  const originalSlots = addon.slots.map((slot) => ({ ...slot }));
  for (let i = 0; i < songs.length; i++) {
    const song = songs[i];
    let n;
    if (reorderExisting) {
      n = i + 1;
      if (n > addon.slots.length + 1) throw new AddonError("This addon does not have enough sequential song slots.");
    } else {
      n = free.find(slot => !used.has(slot));
      if (!n) { while (used.has(next)) next++; n = next++; }
    }
    used.add(n);
    const out = await installSong(addon, { n, js: song.js, ogg: song.ogg });
    // Re-open through the supplied JSZip constructor is handled by caller for appended slots;
    // extend the in-memory slot model so subsequent sequential additions are permitted.
    if (n > addon.slots.length) addon.slots.push({ n, key: keyOf(n), title: song.title || "", words: song.words || 0, hasAudio: true, free: false });
    else {
      const slot = addon.slots.find(s => s.n === n);
      if (slot) Object.assign(slot, { title: song.title || "", words: song.words || 0, hasAudio: true, free: false });
    }
    assignments.push({ id: song.id || null, title: song.title, slot: n });
  }
  if (reorderExisting) {
    for (const slot of originalSlots) {
      if (slot.n <= songs.length || slot.free) continue;
      addon.zip.file(`${addon.bp}scripts/lyrics/${keyOf(slot.n)}.js`,
        'export default { format: "lyricglyph", version: 1, title: "", duration: 0, sync: "word", events: [] };\n');
      addon.zip.remove(`${addon.rp}sounds/songs/${keyOf(slot.n)}.ogg`);
      Object.assign(addon.slots[slot.n - 1], { title: "", words: 0, hasAudio: false, free: true });
    }
  }
  const stableIdentity = await applyProjectIdentity(addon, identity || createProjectIdentity());
  await updatePackDescription(addon, lastSong || songs[songs.length - 1]);
  return { bytes: await addon.zip.generateAsync({ type: "uint8array", compression: "DEFLATE", compressionOptions: { level: 6 } }), assignments, identity: stableIdentity };
}
