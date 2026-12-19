import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { romanizeLyrics, romanizeRecognizedWords, detectScript } from "../js/romanize.js";

const source = await readFile(new URL("../js/vendor/sanscript.js", import.meta.url), "utf8");
const context = {
  module: { exports: {} },
  exports: {},
  atob: globalThis.atob,
  TextDecoder,
  TextEncoder,
  Uint8Array,
  WebAssembly,
};
vm.runInNewContext(source, context);
const sanscript = context.module.exports;

assert.equal(detectScript("तू है कहाँ").id, "devanagari");
assert.equal(detectScript("আমি তোমাকে ভালোবাসি").id, "bengali");
assert.equal(detectScript("Привет, мир!").id, "cyrillic");
assert.equal(detectScript("안녕하세요").id, "hangul");

const hindi = romanizeLyrics("तू है कहाँ", "auto", sanscript);
assert.equal(hindi.text, "tu hai kahan");
assert.deepEqual(hindi.unsupported, []);
const recognizedHindi = romanizeRecognizedWords([
  { text: "तू", start: 1.2, end: 1.5 },
  { text: "है कहाँ", start: 1.6, end: 2.4 },
], sanscript);
assert.deepEqual(recognizedHindi, [
  { text: "tu", start: 1.2, end: 1.5 },
  { text: "hai kahan", start: 1.6, end: 2.4 },
]);

const bengali = romanizeLyrics("আমি তোমাকে ভালোবাসি", "auto", sanscript);
assert.equal(bengali.text, "ami tomake bhalobashi");
assert.deepEqual(bengali.unsupported, []);
assert.equal(romanizeLyrics("আমি তোমাকে ভালোবাসি", "hi", sanscript).text, bengali.text);

const punctuation = romanizeLyrics("तू है कहाँ!\r\nআমি তোমাকে ভালোবাসি।", "auto", sanscript);
assert.equal(punctuation.text, "tu hai kahan!\r\nami tomake bhalobashi।");

const russian = romanizeLyrics("Привет, мир!", "auto", sanscript);
assert.equal(russian.text, "Privet, mir!");

const korean = romanizeLyrics("안녕하세요, 세계", "auto", sanscript);
assert.equal(korean.text, "annyeonghaseyo, segye");

const unsupported = romanizeLyrics("こんにちは世界", "auto", sanscript);
assert.equal(unsupported.text, "こんにちは世界");
assert.deepEqual(unsupported.unsupported, [{ line: 1, script: "Japanese" }]);

const mixed = romanizeLyrics("तू है কোথায়", "auto", sanscript);
assert.equal(mixed.text, "तू है কোথায়");
assert.equal(mixed.unsupported[0].script, "mixed writing systems");

const events = [{ time: 1.25, text: "तू", line: 1 }, { time: 1.8, text: "है", line: 1 }];
const eventSnapshot = structuredClone(events);
romanizeLyrics("तू है", "hi", sanscript);
assert.deepEqual(events, eventSnapshot);

console.log("Local multilingual romanization tests passed.");
