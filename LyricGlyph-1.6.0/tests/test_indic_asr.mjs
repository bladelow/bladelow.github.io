import assert from "node:assert/strict";
import { createNemoFeatures, decodeIndicCtc, parseIndicVocabulary } from "../js/indic-asr.js";

const vocabulary = parseIndicVocabulary([
  "<unk> 0",
  "\u2581नम 1",
  "स्ते 2",
  "\u2581दो 3",
  "स्तो 4",
  "<blk> 5",
].join("\n"));
assert.deepEqual(vocabulary, {
  tokens: ["<unk>", " नम", "स्ते", " दो", "स्तो", "<blk>"],
  blankIndex: 5,
});

const classes = vocabulary.tokens.length;
const frames = 6;
const logits = new Float32Array(frames * classes).fill(-10);
for (const [frame, token] of [[0, 1], [1, 1], [2, 2], [3, classes - 1], [4, 3], [5, 4]]) {
  logits[frame * classes + token] = 0;
}
assert.deepEqual(decodeIndicCtc(logits, [1, frames, classes], vocabulary, 2, 1), [
  { text: "नमस्ते", start: 2, end: 2.12, probability: null },
  { text: "दोस्तो", start: 2.16, end: 2.24, probability: null },
]);
const transposedFrames = classes + 2;
const transposed = new Float32Array(transposedFrames * classes).fill(-10);
for (let frame = 0; frame < transposedFrames; frame++) transposed[(classes - 1) * transposedFrames + frame] = 0;
for (const [frame, token] of [[0, 1], [1, 2]]) {
  transposed[token * transposedFrames + frame] = 1;
}
assert.deepEqual(decodeIndicCtc(transposed, [1, classes, transposedFrames], vocabulary, 0, 1), [
  { text: "नमस्ते", start: 0, end: 0.08, probability: null },
]);

const audio = Float32Array.from({ length: 3200 }, (_, i) => Math.sin(2 * Math.PI * 220 * i / 16000) * 0.2);
const features = createNemoFeatures(audio);
assert.equal(features.frames, 21);
assert.equal(features.validFrames, 20);
assert.equal(features.features.length, 80 * features.frames);
assert.ok(features.features.every(Number.isFinite));
assert.ok(features.features.some((value) => value !== 0));

console.log("Indic Hindi preprocessing and CTC timestamp tests passed.");
