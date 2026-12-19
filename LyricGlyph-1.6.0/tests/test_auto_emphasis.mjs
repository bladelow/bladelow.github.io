import assert from "node:assert/strict";
import { chooseAutoEmphasis, toggleAutoEmphasis } from "../js/auto-emphasis.js";

const words = "i will be there when you need me again and again the night is young but my heart is yours".split(" ")
  .map((text, id) => ({ id, text }));
const lineOf = words.map((_, i) => i < 5 ? 0 : i < 10 ? 1 : i < 16 ? 2 : 3);
const chosen = chooseAutoEmphasis(words, lineOf);
assert.ok(chosen.size <= Math.ceil(words.length * 0.12));
assert.ok([...chosen].every((id) => !["there", "when", "again", "the", "but", "my"].includes(words[id].text)));
assert.equal(chooseAutoEmphasis([], []).size, 0);

const lineEnds = "we will find our forever and keep this love remember".split(" ")
  .map((text, id) => ({ id, text }));
assert.deepEqual([...chooseAutoEmphasis(lineEnds, lineEnds.map((_, i) => i < 5 ? 0 : 1))].sort((a, b) => a - b), [4, 9]);
const manuallyMarked = [{ id: 20, text: "stay", emphasis: true, emphasisSource: "manual" }, ...lineEnds];
const combinedLines = [0, ...lineEnds.map((_, i) => i < 5 ? 0 : 1)];
const firstToggle = toggleAutoEmphasis(manuallyMarked, combinedLines);
assert.equal(firstToggle.active, true);
assert.equal(firstToggle.events[0].emphasisSource, "manual");
assert.equal(firstToggle.count, 2);
const secondToggle = toggleAutoEmphasis(firstToggle.events, combinedLines);
assert.equal(secondToggle.active, false);
assert.equal(secondToggle.events.filter((event) => event.emphasis).length, 1);
assert.equal(secondToggle.events[0].emphasisSource, "manual");
console.log("Sparse auto-emphasis tests passed.");
