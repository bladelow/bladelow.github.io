// LyricGlyph addon v0.6.0 visual style - the same rules the Minecraft addon uses.
// Pure logic (no DOM) so the preview, the exporter and the tests share one source of truth.
//
// The addon keeps these settings PER PLAYER, in game (Settings -> Lyrics Display / Color /
// Emphasis / Size). Studio cannot change them for players; it uses them to PREVIEW lyrics,
// and it writes the per-word data the addon reads (color, emphasis, emphasisSource, line).

export const DISPLAY_MODES = [
  { id: "word", label: "Word by word" },
  { id: "line", label: "Line by line" },
];
export const COLOR_MODES = [
  { id: "single", label: "Single" },
  { id: "rainbow", label: "Rainbow" },
  { id: "custom", label: "Custom RGB" },
];
export const RAINBOW_SCOPES = [
  { id: "letter", label: "Per letter" },
  { id: "word", label: "Per word" },
];
export const PALETTE = [
  { id: "white", label: "White", rgb: [255, 255, 255] },
  { id: "red", label: "Red", rgb: [255, 64, 64] },
  { id: "orange", label: "Orange", rgb: [255, 150, 40] },
  { id: "yellow", label: "Yellow", rgb: [255, 235, 60] },
  { id: "green", label: "Green", rgb: [70, 235, 90] },
  { id: "cyan", label: "Cyan", rgb: [60, 230, 255] },
  { id: "blue", label: "Blue", rgb: [70, 120, 255] },
  { id: "purple", label: "Purple", rgb: [180, 90, 255] },
  { id: "pink", label: "Pink", rgb: [255, 120, 200] },
];
export const EMPHASIS_COLORS = [
  { id: "gold", label: "Gold", rgb: [255, 200, 40] },
  { id: "red", label: "Red", rgb: [255, 60, 60] },
  { id: "cyan", label: "Cyan", rgb: [60, 230, 255] },
  { id: "purple", label: "Purple", rgb: [180, 90, 255] },
  { id: "green", label: "Green", rgb: [70, 235, 90] },
];
export const SIZE_LIMITS = {
  normal: { min: 50, max: 200, step: 10, def: 100 },
  emphasis: { min: 50, max: 300, step: 10, def: 150 },
};

export const DEFAULT_LOOK = {
  displayMode: "word", colorMode: "single", colorPreset: "white", rainbowScope: "letter",
  rgbR: 255, rgbG: 255, rgbB: 255,
  emphasisOn: true, emphasisColor: "gold",
  sizeNormal: SIZE_LIMITS.normal.def, sizeEmphasis: SIZE_LIMITS.emphasis.def,
};

const pickId = (list, id, fallback) => (list.some((o) => o.id === id) ? id : fallback);
function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** Validates every field; anything missing/invalid falls back to its default. */
export function normalizeLook(s = {}) {
  const d = DEFAULT_LOOK;
  return {
    displayMode: pickId(DISPLAY_MODES, s.displayMode, d.displayMode),
    colorMode: pickId(COLOR_MODES, s.colorMode, d.colorMode),
    colorPreset: pickId(PALETTE, s.colorPreset, d.colorPreset),
    rainbowScope: pickId(RAINBOW_SCOPES, s.rainbowScope, d.rainbowScope),
    rgbR: clampInt(s.rgbR, 0, 255, d.rgbR), rgbG: clampInt(s.rgbG, 0, 255, d.rgbG), rgbB: clampInt(s.rgbB, 0, 255, d.rgbB),
    emphasisOn: typeof s.emphasisOn === "boolean" ? s.emphasisOn : d.emphasisOn,
    emphasisColor: pickId(EMPHASIS_COLORS, s.emphasisColor, d.emphasisColor),
    sizeNormal: clampInt(s.sizeNormal, SIZE_LIMITS.normal.min, SIZE_LIMITS.normal.max, d.sizeNormal),
    sizeEmphasis: clampInt(s.sizeEmphasis, SIZE_LIMITS.emphasis.min, SIZE_LIMITS.emphasis.max, d.sizeEmphasis),
  };
}

// ---------------------------------------------------------------- colors
/** "#RRGGBB" / "#RGB" (with or without "#") -> [r,g,b], otherwise null. */
export function parseColor(value) {
  if (typeof value !== "string") return null;
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value.trim());
  if (!m) return null;
  let hex = m[1];
  if (hex.length === 3) hex = hex.split("").map((c) => c + c).join("");
  return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
}
export function toHex(rgb) {
  return "#" + rgb.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("").toUpperCase();
}
/** Same fixed saturation/value as the addon, so previews match in-game colors. */
export function rainbowColor(h) {
  const hue = ((h % 1) + 1) % 1, s = 0.85, v = 1;
  const i = Math.floor(hue * 6), f = hue * 6 - i;
  const p = v * (1 - s), q = v * (1 - f * s), t = v * (1 - (1 - f) * s);
  const [r, g, b] = [[v, t, p], [q, v, p], [p, v, t], [p, q, v], [t, p, v], [v, p, q]][i % 6];
  return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255)];
}
export const GLYPH_HUE_STEP = 0.045;
export const WORD_HUE_STEP = 0.11;

/** Global color of one letter (used when a word has no color of its own and is not emphasized). */
export function pickGlobalColor(look, wordIndex, glyphIndex) {
  switch (look.colorMode) {
    case "custom": return [look.rgbR, look.rgbG, look.rgbB];
    case "rainbow": return look.rainbowScope === "word" ? rainbowColor(wordIndex * WORD_HUE_STEP) : rainbowColor(glyphIndex * GLYPH_HUE_STEP);
    default: return (PALETTE.find((p) => p.id === look.colorPreset) ?? PALETTE[0]).rgb;
  }
}

/**
 * Size + fixed color of one word. Priority (same as the addon):
 *   manual word color  >  emphasis color (emphasized words only)  >  global color mode
 * `color: null` means "use the global color mode".
 */
export function resolveWordLook(word, look) {
  const emphasized = Boolean(look.emphasisOn && word.emphasis);
  const scale = (emphasized ? look.sizeEmphasis : look.sizeNormal) / 100;
  let color = word.color ?? null;
  if (!color && emphasized) color = (EMPHASIS_COLORS.find((c) => c.id === look.emphasisColor) ?? EMPHASIS_COLORS[0]).rgb;
  return { scale, color, emphasized };
}

/** Letters a-z / 0-9 in a word (what the addon actually draws). */
export const glyphCount = (text) => [...String(text).toLowerCase()].filter((c) => /[a-z0-9]/.test(c)).length;

/** Running glyph index before each event (for rainbow "per letter"). */
export function glyphBases(events) {
  const out = []; let n = 0;
  for (const e of events) { out.push(n); n += glyphCount(e.text); }
  return out;
}

/** Preview data for one word: size and the color of every letter. */
export function styleWord(ev, wordIndex, glyphBase, look) {
  const word = { color: parseColor(ev.color), emphasis: ev.emphasis === true };
  const r = resolveWordLook(word, look);
  const letters = [...String(ev.text).toLowerCase()].filter((c) => /[a-z0-9]/.test(c))
    .map((ch, k) => ({ ch, rgb: r.color ?? pickGlobalColor(look, wordIndex, glyphBase + k) }));
  return { scale: r.scale, emphasized: r.emphasized, letters };
}

// ---------------------------------------------------------------- lines
// The addon groups words into lines for "Line by line" mode. Studio writes explicit `line`
// numbers for every word, so what you see here is exactly what the addon shows.
// Same constants as the addon's own fallback grouping:
export const LINE_GAP_SECONDS = 1.3;
export const LINE_MAX_WORDS = 8;
export const LINE_MAX_CHARS = 36;
// Inside one line of the pasted lyrics, a pause this long (instrumental break) still starts a new line.
export const LYRIC_LINE_SPLIT_GAP = 3.0;

/**
 * Groups time-sorted events into lines.
 * Per-event hints (all optional):  ln  = line index in the pasted lyrics,
 *                                  brk = "start" (force a new line here) | "join" (join the previous line)
 * Returns { lineOf, first, last, count }.
 */
export function computeLines(events) {
  const lineOf = [], first = [], last = [];
  let line = -1, words = 0, chars = 0;
  for (let i = 0; i < events.length; i++) {
    const ev = events[i], prev = events[i - 1];
    const len = String(ev.text).trim().length;
    let start;
    if (i === 0) start = true;
    else if (ev.brk === "start") start = true;
    else if (ev.brk === "join") start = false;
    else if (Number.isInteger(ev.ln) && Number.isInteger(prev.ln)) start = ev.ln !== prev.ln || ev.time - prev.time >= LYRIC_LINE_SPLIT_GAP;
    else start = ev.time - prev.time >= LINE_GAP_SECONDS || words >= LINE_MAX_WORDS || chars + (chars ? 1 : 0) + len > LINE_MAX_CHARS;
    if (start) { line++; words = 0; chars = 0; first[line] = i; }
    words++; chars += (chars ? 1 : 0) + len; last[line] = i; lineOf[i] = line;
  }
  return { lineOf, first, last, count: line + 1 };
}
