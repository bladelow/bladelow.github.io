import assert from "node:assert/strict";
import {
  buildWhisperOptions,
  DEFAULT_WHISPER_MODEL,
  getAsrEngine,
  isIndicWhisperLanguage,
  isVisibleAsrLanguage,
  isWhisperLanguage,
  selectWhisperSettings,
} from "../js/whisper-options.js";

assert.deepEqual(buildWhisperOptions(), {
  task: "transcribe",
  return_timestamps: "word",
  chunk_length_s: 30,
});
assert.deepEqual(buildWhisperOptions("hindi"), {
  task: "transcribe",
  return_timestamps: "word",
  chunk_length_s: 30,
  language: "hindi",
});
assert.deepEqual(buildWhisperOptions("bengali").language, "bengali");
assert.equal(isWhisperLanguage("auto"), true);
assert.equal(isWhisperLanguage("hindi"), true);
assert.equal(isWhisperLanguage("not-a-language"), false);
assert.throws(() => buildWhisperOptions("not-a-language"), RangeError);
assert.equal(DEFAULT_WHISPER_MODEL, "Xenova/whisper-base");
assert.deepEqual(selectWhisperSettings(null, null, true), {
  model: "Xenova/whisper-base",
  device: "webgpu",
});
assert.deepEqual(selectWhisperSettings("Xenova/whisper-small", "wasm", true), {
  model: "Xenova/whisper-small",
  device: "wasm",
});
assert.deepEqual(selectWhisperSettings("invalid-model", "webgpu", false), {
  model: "Xenova/whisper-base",
  device: "wasm",
});
assert.equal(isIndicWhisperLanguage("hindi"), true);
assert.equal(isIndicWhisperLanguage("bengali"), true);
assert.equal(isIndicWhisperLanguage("english"), false);
assert.equal(getAsrEngine("hindi"), "indic-conformer");
assert.equal(getAsrEngine("english"), "whisper");
assert.equal(getAsrEngine("french"), "whisper");
assert.equal(isVisibleAsrLanguage("english"), true);
assert.equal(isVisibleAsrLanguage("hindi"), true);
assert.equal(isVisibleAsrLanguage("french"), false);

console.log("Speech-engine routing and language tests passed.");
