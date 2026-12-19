// Generates the LyricGlyph lyrics ES module (same shape as scripts/lyrics/song_NN.js in the addon).
// Per-word fields understood by addon v0.6.0 (all optional): color, emphasis, emphasisSource, line.
import { computeLines, parseColor } from "./addon-style.js";
const WORD_RE = /^[a-z0-9]+$/;
const TIME_TOLERANCE = 0.05;

export class ExportError extends Error {
  constructor(problems) { super(problems.join("\n")); this.problems = problems; }
}

export function sanitizeSongKey(text) {
  const s = String(text || "").trim().replace(/\s+/g, "_").replace(/[^A-Za-z0-9_-]/g, "");
  return s || "song";
}

export function normalizeFilename(name) {
  const n = String(name || "").trim().replace(/[\\/:*?"<>|]/g, "_");
  if (!n || n === ".js") throw new ExportError(["Output filename is empty."]);
  return n.toLowerCase().endsWith(".js") ? n : n + ".js";
}

export function validateEvents(events, duration) {
  const problems = [];
  events.forEach((e, idx) => {
    const label = `Word #${idx + 1} ('${e.text}')`;
    if (typeof e.text !== "string" || !WORD_RE.test(e.text)) problems.push(`${label}: text must be one word using only a-z and 0-9.`);
    if (typeof e.time !== "number" || !Number.isFinite(e.time)) { problems.push(`${label}: timestamp is not a valid number.`); return; }
    if (e.time < 0) problems.push(`${label}: timestamp ${e.time.toFixed(2)}s is negative.`);
    if (duration != null && e.time > duration + TIME_TOLERANCE) problems.push(`${label}: timestamp ${e.time.toFixed(2)}s is after the end of the audio (${duration.toFixed(2)}s).`);
    if (e.color != null && e.color !== "" && !parseColor(e.color)) problems.push(`${label}: color '${e.color}' is not a valid #RRGGBB color.`);
  });
  return problems;
}

export function sortEvents(events) {
  return events.map((e, i) => [e, i]).sort((a, b) => a[0].time - b[0].time || a[1] - b[1]).map((p) => p[0]);
}

/** One event as written in the song file. `line` is the 1-based line number. */
function eventSource(e, line) {
  const parts = [`time: ${e.time.toFixed(2)}`, `text: ${JSON.stringify(e.text)}`];
  const rgb = parseColor(e.color);
  if (rgb) parts.push(`color: ${JSON.stringify("#" + rgb.map((v) => v.toString(16).padStart(2, "0")).join("").toUpperCase())}`);
  if (e.emphasis) {
    parts.push("emphasis: true");
    // Words marked before sources existed were always marked by hand.
    parts.push(`emphasisSource: ${JSON.stringify(e.emphasisSource === "ai" ? "ai" : "manual")}`);
  }
  parts.push(`line: ${line}`);
  return `{ ${parts.join(", ")} }`;
}

/** What the exported words contain (for the Export page). */
export function summarizeEvents(events) {
  const sorted = sortEvents(events);
  const lines = computeLines(sorted);
  return {
    words: sorted.length,
    lines: lines.count,
    longLines: lines.first.filter((f, i) => lines.last[i] - f + 1 > 14).length,
    colored: sorted.filter((e) => parseColor(e.color)).length,
    emphasized: sorted.filter((e) => e.emphasis).length,
    emphasizedByAi: sorted.filter((e) => e.emphasis && e.emphasisSource === "ai").length,
  };
}

export function renderJs(events, { duration, title, artist } = {}) {
  const problems = [];
  if (!events.length) problems.push("There are no lyrics to export.");
  if (!title || !String(title).trim()) problems.push("Enter a song title.");
  problems.push(...validateEvents(events, duration));
  if (problems.length) throw new ExportError(problems);
  const sorted = sortEvents(events);
  const { lineOf } = computeLines(sorted);
  const body = sorted.map((e, i) => "        " + eventSource(e, lineOf[i] + 1)).join(",\n");
  const js =
    "export default {\n" +
    '    format: "lyricglyph",\n' +
    "    version: 1,\n\n" +
    `    title: ${JSON.stringify(String(title).trim())},\n` +
    (artist && String(artist).trim() ? `    artist: ${JSON.stringify(String(artist).trim())},\n` : "") +
    `    duration: ${Math.floor(duration) + 1},\n\n` +
    '    sync: "word",\n\n' +
    "    events: [\n" + body + "\n    ]\n" +
    "};\n";
  const found = (js.match(/\{ time: [0-9.]+, text: "[a-z0-9]+"(?:, color: "#[0-9A-F]{6}")?(?:, emphasis: true, emphasisSource: "(?:ai|manual)")?, line: [0-9]+ \}/g) || []).length;
  if (found !== events.length) throw new ExportError(["Internal check failed: generated JavaScript is malformed."]);
  return js;
}
