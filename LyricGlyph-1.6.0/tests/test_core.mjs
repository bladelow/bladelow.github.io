import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import { normalizeText, parseLyrics, parseLyricsWithLines, selectLyricsForTiming, parseLrc, alignLyrics, matchScore, eventsFromRaw, rankCandidates } from "../js/lyrics.js";
import { renderJs, ExportError, sanitizeSongKey, normalizeFilename, summarizeEvents } from "../js/exporter.js";
import * as AS from "../js/addon-style.js";
import { readTags, guessFromFilename } from "../js/tags.js";
import { openAddon, installSong, installSongs, looksLikeOgg, ensureSongDefinitions, versionAtLeast, parseSongModule } from "../js/addon.js";
import { makeProject, createProjectId, saveProject, getProject, listProjects, removeSongFromProject } from "../js/project-store.js";
const jsZipModule = { exports: {} };
vm.runInNewContext(fs.readFileSync(new URL("../js/vendor/jszip.min.js", import.meta.url), "utf8"), {
  module: jsZipModule,
  exports: jsZipModule.exports,
  require: createRequire(import.meta.url),
  Buffer,
  process,
  setTimeout,
  clearTimeout,
  setImmediate,
  clearImmediate,
  Promise,
  Uint8Array,
  ArrayBuffer,
  DataView,
  TextDecoder,
  TextEncoder,
  console,
});
const JSZip = jsZipModule.exports;
const TEMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "lyricglyph-tests-"));
const tempFile = (name) => path.join(TEMP_DIR, name);
const syncSettingsSource = fs.readFileSync(
  new URL("../../../LyricGlyph_v0_6_0_source/LyricGlyphBP/scripts/sync_settings.js", import.meta.url),
  "utf8"
);
const { DEFAULT_SYNC_OFFSET_SECONDS, SYNC_OFFSET_LIMITS, normalizeSyncOffset, getLyricsStartTime } =
  await import(`data:text/javascript;base64,${Buffer.from(syncSettingsSource).toString("base64")}`);
const styleRegistrySource = fs.readFileSync(
  new URL("../../../LyricGlyph_v0_6_0_source/LyricGlyphBP/scripts/style_registry.js", import.meta.url),
  "utf8"
);
const { getParticleStyleValues } =
  await import(`data:text/javascript;base64,${Buffer.from(styleRegistrySource).toString("base64")}`);
let n = 0; const t = (name, fn) => Promise.resolve(fn()).then(() => { n++; console.log("  ok", name); });

await t("normalize", () => {
  assert.deepEqual(normalizeText("Don't-stop, Baby!"), ["dont", "stop", "baby"]);
  assert.deepEqual(parseLyrics("[Chorus]\nHello (oh) world"), ["hello", "oh", "world"]);
});
await t("timed lyric text prefers Romanized lyrics without changing the original", () => {
  const original = "तू है कहाँ";
  assert.equal(selectLyricsForTiming(original, "tu hai kahan"), "tu hai kahan");
  assert.equal(selectLyricsForTiming(original, "  "), original);
});
await t("lrc parse", () => {
  const l = parseLrc("[00:12.50] hello there\n[01:02.00]second line\nnope");
  assert.equal(l.length, 2); assert.equal(l[0].time, 12.5); assert.equal(l[1].time, 62);
});
await t("align: exact / approx / interpolated", () => {
  const lyr = parseLyrics("hello darkness my old friend i've come to talk with you again");
  const heard = [["hello", 1, 1.4], ["darkness", 1.5, 2], ["my", 2.1, 2.3], ["ol", 2.4, 2.7], ["friend", 2.8, 3.2],
    ["to", 5, 5.2], ["talk", 5.3, 5.6], ["with", 5.7, 5.9], ["you", 6, 6.3], ["again", 6.4, 7]]
    .map(([text, start, end]) => ({ text, start, end }));
  const r = alignLyrics(lyr, heard, 10);
  assert.equal(r.events.length, lyr.length);
  assert.equal(r.events.map((e) => e.text).join(" "), lyr.join(" "));               // text always kept
  assert.equal(r.events[0].time, 1); assert.equal(r.events[4].uncertain, false);
  assert.equal(r.events[3].uncertain, true);                                            // old vs ol
  const come = r.events[6]; assert.ok(come.time >= 3.2 && come.time <= 5, "interpolated between neighbours");
  assert.ok(r.interpolated >= 1 && r.approx === 1);
  for (let i = 1; i < r.events.length; i++) assert.ok(r.events[i].time >= r.events[i - 1].time);
});
await t("align: falls back to synced lines when nothing was heard", () => {
  const lyr = parseLyrics("one two three four five six");
  const lrc = parseLrc("[00:10.00] one two three\n[00:20.00] four five six");
  const r = alignLyrics(lyr, [{ text: "zzz", start: 1, end: 2 }], 40, lrc);
  assert.ok(r.fromLrc); assert.ok(r.events[0].time >= 10 && r.events[3].time >= 20 && r.events[2].time < 20);
});
await t("align: throws without anything heard and no lrc", () => {
  assert.throws(() => alignLyrics(["a", "b"], [], 10));
});
await t("align: rejects unrelated transcripts instead of inventing lyric timings", () => {
  const lyrics = parseLyrics("ham tere bin ab rah nahin sakate tere bin kya vajud mera");
  const unrelated = ["im", "there", "but", "im", "not", "in", "shock"].map((text, i) => ({
    text, start: i, end: i + 0.3,
  }));
  assert.throws(
    () => alignLyrics(lyrics, unrelated, 10),
    /Check that the selected language, lyrics, and audio agree/
  );
});
await t("align: tolerates Indic Romanized spelling variants without changing lyric words or timings", () => {
  const lyrics = parseLyrics("ham tere bin ab rah nahin sakate");
  const transcript = ["hum", "tere", "bin", "ab", "raha", "nahi", "sakte"].map((text, i) => ({
    text, start: 2 + i * 0.5, end: 2.3 + i * 0.5,
  }));
  const result = alignLyrics(lyrics, transcript, 10, undefined, { phonetic: true });
  assert.equal(result.events.map((event) => event.text).join(" "), "ham tere bin ab rah nahin sakate");
  assert.equal(result.events[0].time, 2);
  assert.equal(result.events[4].time, 4);
  assert.ok(result.approx >= 3);
  assert.ok(result.events.filter((event) => event.note === "phonetic spelling match - check").every((event) => event.uncertain));
});
await t("align: Indic phonetic matching still rejects unrelated speech", () => {
  const lyrics = parseLyrics("ham tere bin ab rah nahin sakate");
  const unrelated = ["computer", "weather", "window", "garden", "yellow", "music"].map((text, i) => ({
    text, start: i, end: i + 0.3,
  }));
  assert.throws(() => alignLyrics(lyrics, unrelated, 10, undefined, { phonetic: true }), /Check that the selected language/);
});
await t("matchScore prefers the right lyrics", () => {
  const heard = "hello darkness my old friend".split(" ").map((text, i) => ({ text, start: i, end: i + 0.5 }));
  assert.ok(matchScore(parseLyrics("hello darkness my old friend"), heard) > matchScore(parseLyrics("totally different words here"), heard));
});
await t("eventsFromRaw", () => {
  const r = eventsFromRaw([{ text: " Don't", start: 2, end: 2.4 }, { text: "...", start: 3, end: 3.1 }, { text: "Hi", start: 1, end: 1.2 }], 10);
  assert.deepEqual(r.events.map((e) => e.text), ["hi", "dont"]); assert.equal(r.dropped.length, 1);
});
await t("rankCandidates sorts by duration closeness", () => {
  const r = rankCandidates([{ id: 1, trackName: "A", artistName: "X", duration: 300, plainLyrics: "x" }, { id: 2, trackName: "A", artistName: "Y", duration: 201, plainLyrics: "x" }, { id: 3, instrumental: true }], 200);
  assert.equal(r[0].id, 2); assert.equal(r.length, 2);
});
await t("export matches addon format and validates", () => {
  const js = renderJs([{ time: 2.5, text: "hi" }, { time: 1, text: "yo" }], { duration: 10.2, title: "My Song" });
  assert.match(js, /format: "lyricglyph"/); assert.match(js, /title: "My Song"/); assert.match(js, /duration: 11,/);
  assert.ok(js.indexOf('"yo"') < js.indexOf('"hi"'));
  assert.throws(() => renderJs([{ time: 1, text: "Hi!" }], { duration: 5, title: "x" }), ExportError);
  assert.throws(() => renderJs([{ time: 9, text: "hi" }], { duration: 5, title: "x" }), ExportError);
  assert.throws(() => renderJs([], { duration: 5, title: "x" }), ExportError);
  assert.equal(sanitizeSongKey("My song!"), "My_song"); assert.equal(normalizeFilename("a"), "a.js");
});
await t("existing addon lyric modules parse safely with artist, styling, and line data", () => {
  const js = renderJs([
    { time: 1.25, text: "hello", ln: 0, emphasis: true, emphasisSource: "ai", color: "#FF5722" },
    { time: 2, text: "world", ln: 1 },
  ], { duration: 5, title: "Test", artist: "BladeLow" });
  const parsed = parseSongModule(js);
  assert.equal(parsed.parseable, true);
  assert.equal(parsed.title, "Test");
  assert.equal(parsed.artist, "BladeLow");
  assert.deepEqual(parsed.events.map(({ time, text, emphasis, emphasisSource, color, ln }) =>
    ({ time, text, emphasis, emphasisSource, color, ln })), [
    { time: 1.25, text: "hello", emphasis: true, emphasisSource: "ai", color: "#FF5722", ln: 0 },
    { time: 2, text: "world", emphasis: undefined, emphasisSource: undefined, color: undefined, ln: 1 },
  ]);
  globalThis.__addonParserShouldNotRun = false;
  const unsafe = parseSongModule('globalThis.__addonParserShouldNotRun = true; export default { title: "No", events: [] };');
  assert.equal(unsafe.title, "No");
  assert.equal(globalThis.__addonParserShouldNotRun, false);
  delete globalThis.__addonParserShouldNotRun;
});
await t("exported js is loadable by node (real ES module)", async () => {
  const js = renderJs([{ time: 1, text: "hi" }], { duration: 5, title: "T" });
  const p = tempFile("_lf_export_test.mjs"); fs.writeFileSync(p, js);
  const m = await import(pathToFileURL(p).href); assert.equal(m.default.events[0].text, "hi"); assert.equal(m.default.format, "lyricglyph");
});
await t("filename + tag guessing", () => {
  assert.deepEqual(guessFromFilename("03 - Simon & Garfunkel - The Sound of Silence (Official Video).ogg"), { artist: "Simon & Garfunkel", title: "The Sound of Silence" });
  assert.deepEqual(guessFromFilename("From_The_Start.mp3"), { artist: "", title: "From The Start" });
});
await t("tags read from real ogg + mp3 made with ffmpeg", () => {
  const oggPath = tempFile("_t.ogg"), mp3Path = tempFile("_t.mp3");
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=f=440:d=1", "-metadata", "title=Test Song", "-metadata", "artist=Test Artist", oggPath]);
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=f=440:d=1", "-metadata", "title=Mp3 Song", "-metadata", "artist=Mp3 Artist", "-id3v2_version", "3", mp3Path]);
  const rd = (p) => { const b = fs.readFileSync(p); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); };
  const o = readTags(rd(oggPath), "x.ogg"), m = readTags(rd(mp3Path), "x.mp3");
  assert.deepEqual([o.title, o.artist], ["Test Song", "Test Artist"]);
  assert.deepEqual([m.title, m.artist], ["Mp3 Song", "Mp3 Artist"]);
  assert.ok(looksLikeOgg(new Uint8Array(rd(oggPath))));
});

// ---- addon patching against the user's REAL addon
const fixture = (v) => fileURLToPath(new URL(`./fixtures/LyricGlyph_v${v}.mcaddon`, import.meta.url));
const ADDON = process.env.LYRICGLYPH_TEST_ADDON || [fixture("0.6.0"), fixture("0.5.0")].find((p) => fs.existsSync(p)) || fixture("0.6.0");
if (fs.existsSync(ADDON)) {
const buf = fs.readFileSync(ADDON);
const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
await t("real addon: slots detected (7 used, 5 free)", async () => {
  const a = await openAddon(JSZip, ab);
  assert.equal(a.slots.length, 12);
  assert.equal(a.slots.filter((s) => !s.free).length, 7);
  assert.equal(a.slots[0].title, "From The Start"); assert.ok(a.slots[0].words > 100); assert.equal(a.slots[7].free, true);
  assert.ok(a.slots.filter(s => !s.free).every(s => s.parseable), "all existing lyric modules must be safely editable");
});
await t("real addon: existing songs can be reordered and deleted while audio follows each lyric slot", async () => {
  const a = await openAddon(JSZip, ab);
  const selected = a.slots.filter(slot => !slot.free).slice(0, 2);
  const songs = [];
  for (const slot of selected) {
    const audio = await a.zip.file(`${a.rp}sounds/songs/${slot.key}.ogg`).async("uint8array");
    songs.push({
      id: `slot-${slot.n}`, title: slot.title, artist: slot.artist, duration: slot.duration,
      events: slot.events, words: slot.words,
      js: renderJs(slot.events, { duration: slot.duration, title: slot.title, artist: slot.artist }),
      ogg: audio,
    });
  }
  const originalFirstAudio = [...songs[0].ogg];
  const originalSecondAudio = [...songs[1].ogg];
  const result = await installSongs(a, songs.reverse(), { reorderExisting: true });
  assert.deepEqual(result.assignments.map(item => item.slot), [1, 2]);
  const output = await openAddon(JSZip, result.bytes.buffer.slice(result.bytes.byteOffset, result.bytes.byteOffset + result.bytes.byteLength));
  assert.equal(output.slots[0].title, songs[0].title);
  assert.equal(output.slots[1].title, songs[1].title);
  assert.equal(output.slots[2].free, true);
  assert.deepEqual([...(await output.zip.file(`${output.rp}sounds/songs/song_01.ogg`).async("uint8array"))], originalSecondAudio);
  assert.deepEqual([...(await output.zip.file(`${output.rp}sounds/songs/song_02.ogg`).async("uint8array"))], originalFirstAudio);
  assert.equal(output.zip.file(`${output.rp}sounds/songs/song_03.ogg`), null);
});
await t("real addon: install into free slot 8, rest untouched", async () => {
  const a = await openAddon(JSZip, ab);
  const fakeOgg = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 1, 2, 3, 4]);
  const js = renderJs([{ time: 1, text: "hello" }], { duration: 30, title: "New Song" });
  const out = await installSong(a, { n: 8, js, ogg: fakeOgg });
  const z = await JSZip.loadAsync(out);
  assert.equal(await z.file("LyricGlyphBP/scripts/lyrics/song_08.js").async("string"), js);
  assert.deepEqual([...(await z.file("LyricGlyphRP/sounds/songs/song_08.ogg").async("uint8array"))], [...fakeOgg]);
  const orig = await JSZip.loadAsync(ab);
  for (const f of ["LyricGlyphBP/scripts/lyrics/song_01.js", "LyricGlyphRP/sounds/songs/song_01.ogg", "LyricGlyphBP/manifest.json"])
    assert.equal((await z.file(f).async("uint8array")).length, (await orig.file(f).async("uint8array")).length);
  assert.equal(Object.keys(z.files).length, Object.keys(orig.files).length);
  const b = await openAddon(JSZip, out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength));
  assert.equal(b.slots[7].title, "New Song");
});
await t("real addon: brand-new slot 13 is registered in index + sound defs", async () => {
  const a = await openAddon(JSZip, ab);
  const js = renderJs([{ time: 1, text: "hello" }], { duration: 30, title: "Thirteen" });
  const out = await installSong(a, { n: 13, js, ogg: new Uint8Array([0x4f, 0x67, 0x67, 0x53]) });
  const z = await JSZip.loadAsync(out);
  const idx = await z.file("LyricGlyphBP/scripts/songs_index.js").async("string");
  assert.match(idx, /import lyrics_13 from "\.\/lyrics\/song_13\.js";/); assert.match(idx, /lyrics_12,\n\s+lyrics_13\n\];/);
  const defs = JSON.parse(await z.file("LyricGlyphRP/sounds/sound_definitions.json").async("string"));
  assert.ok(defs.sound_definitions["lyricglyph.song.song_13"]);
  // the patched index must still be valid JS that yields 5 visible songs
  const indexDir = tempFile("_idx");
  fs.mkdirSync(path.join(indexDir, "lyrics"), { recursive: true });
  fs.writeFileSync(path.join(indexDir, "package.json"), JSON.stringify({ type: "module" }));
  fs.writeFileSync(path.join(indexDir, "songs_index.js"), idx);
  for (let i = 1; i <= 13; i++) {
    const k = String(i).padStart(2, "0"); const f = z.file(`LyricGlyphBP/scripts/lyrics/song_${k}.js`);
    fs.writeFileSync(path.join(indexDir, "lyrics", `song_${k}.js`), f ? await f.async("string") : "export default {};");
  }
  const m = await import(pathToFileURL(path.join(indexDir, "songs_index.js")).href + "?x=" + Date.now());
  assert.equal(m.SONG_LIST.length, 8); assert.equal(m.SONG_LIST[7].title, "Thirteen");
});
await t("real v0.5.0 addon: multi-song export fills free slots and appends a new slot and updates pack descriptions", async () => {
  const base = await openAddon(JSZip, ab);
  const songs = Array.from({ length: 6 }, (_, i) => {
    const title = i === 5 ? "Studio Test Six" : `Studio Test ${i + 1}`;
    const event = { time: i + 1, text: i === 1 ? "world" : "hello", ...(i === 1 ? { emphasis: true } : {}) };
    return { title, duration: 20, events: [event], js: renderJs([event], { duration: 20, title }), ogg: new Uint8Array([0x4f,0x67,0x67,0x53,i,2]), words: 1 };
  });
  const result = await installSongs(base, songs, { lastSong: { title: "Studio Test Six", artist: "BladeLow" } });
  assert.equal(result.assignments.length, 6);
  assert.equal(result.assignments[5].slot, 13);
  assert.notEqual(result.assignments[0].slot, result.assignments[1].slot);
  const out = await JSZip.loadAsync(result.bytes);
  const bp = JSON.parse(await out.file("LyricGlyphBP/manifest.json").async("string"));
  const rp = JSON.parse(await out.file("LyricGlyphRP/manifest.json").async("string"));
  assert.equal(bp.header.description, "LyricGlyph is made by @BladeLow\nLast update: Studio Test Six");
  assert.equal(rp.header.description, bp.header.description);
  assert.equal(bp.dependencies.find(d => d.uuid)?.uuid, rp.header.uuid);
  assert.equal(new Set([bp.header.uuid, rp.header.uuid, ...bp.modules.map(m=>m.uuid), ...rp.modules.map(m=>m.uuid)]).size, 5);
  for (const assignment of result.assignments) {
    const k = String(assignment.slot).padStart(2, "0");
    assert.ok(out.file(`LyricGlyphBP/scripts/lyrics/song_${k}.js`));
    assert.ok(out.file(`LyricGlyphRP/sounds/songs/song_${k}.ogg`));
  }
  if (base.supportsStyle) {
    const defs = JSON.parse(await out.file("LyricGlyphRP/sounds/sound_definitions.json").async("string")).sound_definitions;
    for (const slot of [1, 13]) { const id = `lyricglyph.song.song_${String(slot).padStart(2, "0")}`; assert.ok(defs[id] && defs[id + ".fx"] && defs[id + ".rec"], `defs for slot ${slot}`); }
    assert.equal(base.hasChannels, true);
  }
  const updated = await openAddon(JSZip, result.bytes.buffer.slice(result.bytes.byteOffset, result.bytes.byteOffset + result.bytes.byteLength));
  assert.equal(updated.slots.filter(slot => !slot.free).length, 13);
  assert.equal(await out.file("LyricGlyphBP/scripts/lyrics/song_01.js").async("string"), await (await JSZip.loadAsync(ab)).file("LyricGlyphBP/scripts/lyrics/song_01.js").async("string"));
});
await t("project UUID identity stays stable on re-export and differs for a new project", async () => {
  const base1 = await openAddon(JSZip, ab);
  const song = { title: "Identity Test", js: renderJs([{ time: 1, text: "test" }], { duration: 5, title: "Identity Test" }), ogg: new Uint8Array([0x4f,0x67,0x67,0x53]), words: 1 };
  const first = await installSongs(base1, [song], {});
  const base2 = await openAddon(JSZip, ab);
  const second = await installSongs(base2, [song], { identity: first.identity });
  assert.deepEqual(second.identity, first.identity);
  const a = await JSZip.loadAsync(first.bytes), b = await JSZip.loadAsync(second.bytes);
  const ma = JSON.parse(await a.file("LyricGlyphBP/manifest.json").async("string"));
  const mb = JSON.parse(await b.file("LyricGlyphBP/manifest.json").async("string"));
  assert.equal(ma.header.uuid, mb.header.uuid);
  const third = await installSongs(await openAddon(JSZip, ab), [song], {});
  assert.notEqual(third.identity.bpHeader, first.identity.bpHeader);
});
} else {
  console.log("  skip real-addon integration tests (optional addon fixture was not provided)");
}
await t("emphasis metadata is retained in the generated song module", () => {
  const js = renderJs([{ time: 1, text: "hello", emphasis: true }, { time: 2, text: "world" }], { duration: 5, title: "Emphasis" });
  assert.match(js, /text: "hello", emphasis: true, emphasisSource: "manual", line: 1 \}/);
  assert.match(js, /text: "world", line: 1 \}/);
});

// ---- addon v0.6.0 features: lines, colors, emphasis, sizes (same rules as the addon)
await t("parseLyricsWithLines returns the same words as parseLyrics, plus real lyric lines", () => {
  const txt = "[Verse 1]\nDon't you notice\nhow I get quiet\n\n[Chorus]\nWhen (oh) you walk-in";
  const a = parseLyrics(txt), b = parseLyricsWithLines(txt);
  assert.deepEqual(b.words, a);
  assert.deepEqual(b.lineOf, [0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 2]);
});
await t("colors: #RGB/#RRGGBB parse, invalid is rejected, hex round trip", () => {
  assert.deepEqual(AS.parseColor("#FF5722"), [255, 87, 34]); assert.deepEqual(AS.parseColor("f00"), [255, 0, 0]);
  assert.equal(AS.parseColor("red"), null); assert.equal(AS.parseColor(null), null); assert.equal(AS.parseColor("#12345"), null);
  assert.equal(AS.toHex([255, 87, 34]), "#FF5722");
});
await t("particle style values explicitly map white and preserve RGB colors", () => {
  assert.deepEqual(getParticleStyleValues([255, 255, 255], 1), { ir: 0, ig: 0, ib: 0, ds: 0 });
  assert.deepEqual(getParticleStyleValues([255, 0, 64], 1.5), { ir: 0, ig: 1, ib: 191 / 255, ds: 0.5 });
});
await t("priority: word color > emphasis color > global color; emphasis only for emphasis:true", () => {
  const look = AS.normalizeLook({ colorMode: "custom", rgbR: 1, rgbG: 2, rgbB: 3, emphasisColor: "cyan", sizeEmphasis: 200 });
  const plain = AS.styleWord({ text: "ab" }, 0, 0, look), emph = AS.styleWord({ text: "ab", emphasis: true }, 0, 0, look);
  const both = AS.styleWord({ text: "ab", emphasis: true, color: "#ff0000" }, 0, 0, look), fake = AS.styleWord({ text: "ab", emphasis: "yes" }, 0, 0, look);
  assert.deepEqual(plain.letters[0].rgb, [1, 2, 3]); assert.equal(plain.scale, 1);
  assert.deepEqual(emph.letters[0].rgb, [60, 230, 255]); assert.equal(emph.scale, 2);
  assert.deepEqual(both.letters[0].rgb, [255, 0, 0]); assert.equal(both.scale, 2);
  assert.equal(fake.scale, 1); assert.deepEqual(fake.letters[0].rgb, [1, 2, 3]);
  const off = AS.styleWord({ text: "ab", emphasis: true }, 0, 0, AS.normalizeLook({ emphasisOn: false, sizeEmphasis: 300 }));
  assert.equal(off.scale, 1);   // emphasis disabled -> normal look
});
await t("rainbow is deterministic and spreads colors; settings are clamped", () => {
  const look = AS.normalizeLook({ colorMode: "rainbow" });
  const a = AS.styleWord({ text: "rainbow" }, 3, 10, look).letters.map((l) => l.rgb.join()), b = AS.styleWord({ text: "rainbow" }, 3, 10, look).letters.map((l) => l.rgb.join());
  assert.deepEqual(a, b); assert.ok(new Set(a).size >= 5);
  const word = AS.styleWord({ text: "rainbow" }, 3, 10, AS.normalizeLook({ colorMode: "rainbow", rainbowScope: "word" }));
  assert.equal(new Set(word.letters.map((l) => l.rgb.join())).size, 1);
  const bad = AS.normalizeLook({ displayMode: "x", rgbR: 999, rgbG: -4, sizeNormal: 5000, sizeEmphasis: 1, emphasisColor: "pink" });
  assert.deepEqual([bad.displayMode, bad.rgbR, bad.rgbG, bad.sizeNormal, bad.sizeEmphasis, bad.emphasisColor], ["word", 255, 0, 200, 50, "gold"]);
});
await t("lines: pasted lyric lines, manual breaks, gap fallback", () => {
  const ev = [{ time: 1, text: "a", ln: 0 }, { time: 1.5, text: "b", ln: 0 }, { time: 2, text: "c", ln: 1 }, { time: 9, text: "d", ln: 1 }];
  assert.deepEqual(AS.computeLines(ev).lineOf, [0, 0, 1, 2]);                       // ln change + long pause inside a lyric line
  ev[1].brk = "start"; ev[2].brk = "join";
  assert.deepEqual(AS.computeLines(ev).lineOf, [0, 1, 1, 2]);                       // manual overrides win
  const plain = [{ time: 1, text: "a" }, { time: 1.4, text: "b" }, { time: 5, text: "c" }];
  assert.deepEqual(AS.computeLines(plain).lineOf, [0, 0, 1]);                       // no hints: pause >= 1.3 s
  const many = Array.from({ length: 10 }, (_, i) => ({ time: i * 0.3, text: "x" }));
  assert.equal(AS.computeLines(many).count, 2);                                     // 8 words per line
});
await t("export writes color / emphasis / emphasisSource / line and stays loadable", async () => {
  const ev = [{ time: 1, text: "this" }, { time: 1.4, text: "is", color: "#fff" }, { time: 1.9, text: "amazing", color: "#ff5722", emphasis: true, emphasisSource: "ai" },
    { time: 8, text: "next", ln: 0, brk: "start" }, { time: 8.4, text: "line", emphasis: true }];
  const js = renderJs(ev, { duration: 10, title: "Meta" });
  assert.match(js, /text: "is", color: "#FFFFFF", line: 1 \}/);
  assert.match(js, /text: "amazing", color: "#FF5722", emphasis: true, emphasisSource: "ai", line: 1 \}/);
  assert.match(js, /text: "next", line: 2 \}/);
  assert.match(js, /text: "line", emphasis: true, emphasisSource: "manual", line: 2 \}/);   // legacy emphasis counts as manual
  const p = tempFile("_lf_meta.mjs"); fs.writeFileSync(p, js); const m = await import(pathToFileURL(p).href + "?x=" + Date.now());
  assert.equal(m.default.events[2].emphasis, true); assert.equal(m.default.events[2].color, "#FF5722"); assert.equal(m.default.events[4].line, 2);
  assert.deepEqual(summarizeEvents(ev), { words: 5, lines: 2, longLines: 0, colored: 2, emphasized: 2, emphasizedByAi: 1 });
  assert.throws(() => renderJs([{ time: 1, text: "hi", color: "banana" }], { duration: 5, title: "x" }), ExportError);
});
await t("addon audio-channel sound definitions are registered for new songs (v0.6.0)", () => {
  const d = ensureSongDefinitions({ sound_definitions: {} }, 13, true).sound_definitions;
  assert.equal(d["lyricglyph.song.song_13"].category, "music");
  assert.equal(d["lyricglyph.song.song_13.fx"].category, "sound"); assert.equal(d["lyricglyph.song.song_13.fx"].sounds[0].is3D, false);
  assert.equal(d["lyricglyph.song.song_13.rec"].category, "record");
  assert.deepEqual(Object.keys(ensureSongDefinitions({ sound_definitions: {} }, 2, false).sound_definitions), ["lyricglyph.song.song_02"]);   // older addons: unchanged behaviour
  assert.ok(versionAtLeast([0, 6, 0], [0, 6, 0]) && versionAtLeast([1, 0, 0], [0, 6, 0]) && !versionAtLeast([0, 5, 9], [0, 6, 0]) && !versionAtLeast(null, [0, 6, 0]));
});
await t("addon lyrics sync offset defaults, clamps and follows slider steps", () => {
  assert.equal(DEFAULT_SYNC_OFFSET_SECONDS, 0.3);
  assert.equal(normalizeSyncOffset(undefined), 0.3);
  assert.equal(normalizeSyncOffset(-1.27), SYNC_OFFSET_LIMITS.min);
  assert.equal(normalizeSyncOffset(1.27), SYNC_OFFSET_LIMITS.max);
  assert.equal(normalizeSyncOffset(0.26), 0.3);
  assert.equal(normalizeSyncOffset(-0.26), -0.3);
  assert.equal(normalizeSyncOffset(0), 0);
  assert.equal(getLyricsStartTime(10_000, 0.3), 10_300);
  assert.equal(getLyricsStartTime(10_000, -0.5), 9_500);
});
await t("project records get independent ids and stable song collection defaults", () => {
  const a = makeProject(), b = makeProject();
  assert.notEqual(a.id, b.id); assert.deepEqual(a.songs, []); assert.ok(createProjectId());
});
await t("removing one saved song preserves the rest of the project", () => {
  const project = makeProject({ songs: [{ id: "keep", title: "Keep" }, { id: "remove", title: "Remove" }] });
  const updated = removeSongFromProject(project, "remove");
  assert.deepEqual(updated.songs, [{ id: "keep", title: "Keep" }]);
  assert.equal(updated.id, project.id);
  assert.deepEqual(project.songs.map(song => song.id), ["keep", "remove"]);
});
await t("project persistence stores and retrieves song blobs through IndexedDB", async () => {
  const stores = new Map();
  const fakeIDB = {
    open() {
      const req = {};
      queueMicrotask(() => {
        const db = {
          objectStoreNames: { contains: name => stores.has(name) },
          createObjectStore(name) { stores.set(name, new Map()); },
          transaction(name) {
            const data = stores.get(name);
            const tx = { objectStore: () => ({
              put(value) { data.set(value.id, value); queueMicrotask(() => tx.oncomplete?.()); },
              get(id) { const r = {}; queueMicrotask(() => { r.result = data.get(id); r.onsuccess?.(); }); return r; },
              getAll() { const r = {}; queueMicrotask(() => { r.result = [...data.values()]; r.onsuccess?.(); }); return r; }
            }) , abort() {} };
            return tx;
          }, close() {}
        };
        req.result = db; req.onupgradeneeded?.(); req.onsuccess?.();
      });
      return req;
    }
  };
  const project = makeProject({ songs: [{ id: "song-a", audioBlob: new Blob(["audio"]), events: [{ time: 1, text: "hi" }] }] });
  await saveProject(project, fakeIDB);
  const restored = await getProject(project.id, fakeIDB);
  assert.equal(restored.songs[0].id, "song-a");
  assert.equal(await restored.songs[0].audioBlob.text(), "audio");
  assert.equal((await listProjects(fakeIDB)).length, 1);
  await saveProject(removeSongFromProject(restored, "song-a"), fakeIDB);
  assert.deepEqual((await getProject(project.id, fakeIDB)).songs, []);
});
console.log(`\n${n} tests passed`);
fs.rmSync(TEMP_DIR, { recursive: true, force: true });
