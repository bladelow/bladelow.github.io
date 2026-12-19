import assert from "node:assert/strict";
import {
  DEFAULT_SETTINGS, MODEL_CACHE_OPTIONS, normalizeSettings, projectForStorage,
  clearSongAudioCache, clearModelCache,
} from "../js/cache-manager.js";

assert.deepEqual({ ...DEFAULT_SETTINGS }, {
  reduceMotion: false,
  cacheModels: true,
  cacheAddonAudio: false,
  cacheEditedAudio: true,
});
assert.deepEqual(normalizeSettings({ cacheModels: false, reduceMotion: "yes" }), {
  ...DEFAULT_SETTINGS,
  cacheModels: false,
});

const originalAudio = new Blob(["original"]);
const editedAudio = new Blob(["edited"]);
const project = {
  id: "project",
  songs: [
    { id: "addon", addonSourceId: "pack", audioBlob: originalAudio, audioCacheSource: "addon", lyrics: "one" },
    { id: "edited", audioBlob: editedAudio, audioCacheSource: "edited", lyrics: "two" },
    { id: "excluded", audioBlob: new Blob(["excluded"]), audioCacheSource: "none", lyrics: "three" },
  ],
};
const defaultsSaved = projectForStorage(project, DEFAULT_SETTINGS);
assert.equal(defaultsSaved.songs[0].audioBlob, undefined);
assert.equal(await defaultsSaved.songs[1].audioBlob.text(), "edited");
assert.equal(defaultsSaved.songs[0].lyrics, "one");
assert.equal(project.songs[0].audioBlob, originalAudio);
const addonEnabled = projectForStorage(project, { ...DEFAULT_SETTINGS, cacheAddonAudio: true });
assert.equal(await addonEnabled.songs[0].audioBlob.text(), "original");
assert.equal(addonEnabled.songs[2].audioBlob, undefined);
const legacyAddon = projectForStorage({
  songs: [{ id: "legacy", addonSourceId: "pack", audioBlob: originalAudio }],
}, DEFAULT_SETTINGS);
assert.equal(legacyAddon.songs[0].audioBlob, undefined);

const clearedOne = clearSongAudioCache(project, "edited");
assert.equal(clearedOne.removed, 1);
assert.equal(clearedOne.project.songs[1].audioBlob, undefined);
assert.equal(clearedOne.project.songs[1].audioCacheSource, "none");
assert.equal(project.songs[1].audioBlob, editedAudio);
const clearedAll = clearSongAudioCache(project);
assert.equal(clearedAll.removed, 3);
assert.ok(clearedAll.project.songs.every((song) => !song.audioBlob && song.audioCacheSource === "none"));

class MemoryCache {
  constructor(urls) { this.entries = new Map(urls.map((url) => [url, { url }])); }
  async keys() { return [...this.entries.values()]; }
  async delete(request) { return this.entries.delete(request.url); }
}
class MemoryCacheStorage {
  constructor(entries) { this.entries = new Map(Object.entries(entries)); }
  async keys() { return [...this.entries.keys()]; }
  async open(name) { return this.entries.get(name); }
  async delete(name) { return this.entries.delete(name); }
}
const whisperBase = "https://huggingface.co/Xenova/whisper-base/resolve/main/model.onnx";
const whisperTiny = "https://huggingface.co/Xenova/whisper-tiny/resolve/main/model.onnx";
const hindi = "https://huggingface.co/OpenVoiceOS-Model-Exports/ai4bharat-indicconformer-hi-onnx/resolve/rev/model.onnx";
const vocal = "https://huggingface.co/Blane187/all_public_uvr_models/resolve/main/Kim_Vocal_2.onnx";
const unrelated = "https://example.com/unrelated";
const caches = new MemoryCacheStorage({
  "transformers-cache": new MemoryCache([whisperBase, whisperTiny, unrelated]),
  "lyricglyph-asr-models-v1": new MemoryCache([hindi]),
  "web-demix2-models": new MemoryCache([vocal]),
  "other-app-cache": new MemoryCache([unrelated]),
});
assert.equal(await clearModelCache(caches, "whisper-base"), 1);
assert.equal((await (await caches.open("transformers-cache")).keys()).length, 2);
assert.equal(await clearModelCache(caches, "hindi"), 1);
assert.equal((await caches.keys()).includes("lyricglyph-asr-models-v1"), false);
assert.equal(await clearModelCache(caches, "vocal-separation"), 1);
assert.equal((await caches.keys()).includes("web-demix2-models"), false);
assert.equal(await clearModelCache(caches), 1);
assert.equal((await (await caches.open("other-app-cache")).keys()).length, 1);
assert.equal((await (await caches.open("transformers-cache")).keys()).length, 1);
assert.equal(MODEL_CACHE_OPTIONS.length, 5);

console.log("Settings and cache tests passed");
