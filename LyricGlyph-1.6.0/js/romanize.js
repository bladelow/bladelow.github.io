import { transliterate as transliterateUnicode } from "./vendor/transliteration.esm.min.js";

const SCRIPT_RANGES = [
  { id: "devanagari", label: "Devanagari", scheme: "devanagari", start: 0x0900, end: 0x097f },
  { id: "bengali", label: "Bengali", scheme: "bengali", start: 0x0980, end: 0x09ff },
  { id: "gurmukhi", label: "Gurmukhi", scheme: "gurmukhi", start: 0x0a00, end: 0x0a7f },
  { id: "gujarati", label: "Gujarati", scheme: "gujarati", start: 0x0a80, end: 0x0aff },
  { id: "oriya", label: "Odia", scheme: "oriya", start: 0x0b00, end: 0x0b7f },
  { id: "tamil", label: "Tamil", scheme: "tamil", start: 0x0b80, end: 0x0bff },
  { id: "telugu", label: "Telugu", scheme: "telugu", start: 0x0c00, end: 0x0c7f },
  { id: "kannada", label: "Kannada", scheme: "kannada", start: 0x0c80, end: 0x0cff },
  { id: "malayalam", label: "Malayalam", scheme: "malayalam", start: 0x0d00, end: 0x0d7f },
  { id: "sinhala", label: "Sinhala", scheme: "sinhala", start: 0x0d80, end: 0x0dff },
  { id: "thai", label: "Thai", start: 0x0e00, end: 0x0e7f },
  { id: "hangul", label: "Korean", start: 0x1100, end: 0x11ff },
  { id: "hangul", label: "Korean", start: 0xac00, end: 0xd7af },
  { id: "cyrillic", label: "Cyrillic", start: 0x0400, end: 0x052f },
  { id: "arabic", label: "Arabic", start: 0x0600, end: 0x06ff },
  { id: "arabic", label: "Arabic", start: 0x0750, end: 0x077f },
  { id: "arabic", label: "Arabic", start: 0x08a0, end: 0x08ff },
  { id: "greek", label: "Greek", start: 0x0370, end: 0x03ff },
];

const INDIC_SCRIPTS = new Map(
  SCRIPT_RANGES.filter((script) => script.scheme).map((script) => [script.id, script])
);
const LANGUAGE_SCRIPTS = {
  hi: "devanagari", mr: "devanagari", ne: "devanagari",
  bn: "bengali", as: "bengali", gu: "gujarati", pa: "gurmukhi",
  or: "oriya", ta: "tamil", te: "telugu", kn: "kannada",
  ml: "malayalam", si: "sinhala", ko: "hangul", ru: "cyrillic",
  ja: "japanese", ar: "arabic", th: "thai",
};
const unsupportedLabels = {
  arabic: "Arabic-script lyrics",
  chinese: "Chinese characters",
  japanese: "Japanese",
  thai: "Thai",
  mixed: "mixed writing systems",
  other: "this writing system",
};

function isInRange(char, range) {
  const cp = char.codePointAt(0);
  return cp >= range.start && cp <= range.end;
}

function hasScript(text, id) {
  return [...text].some((char) => SCRIPT_RANGES.some((range) => range.id === id && isInRange(char, range)));
}

function isNonLatinLetter(char) {
  return /\p{L}/u.test(char) && !/\p{Script=Latin}/u.test(char);
}

export function detectScript(text) {
  const counts = new Map();
  for (const char of text) {
    if (!isNonLatinLetter(char)) continue;
    const cp = char.codePointAt(0);
    if (cp >= 0x3040 && cp <= 0x30ff) {
      counts.set("japanese", (counts.get("japanese") || 0) + 1);
      continue;
    }
    if (cp >= 0x3400 && cp <= 0x9fff) {
      counts.set("cjk", (counts.get("cjk") || 0) + 1);
      continue;
    }
    const range = SCRIPT_RANGES.find((candidate) => isInRange(char, candidate));
    const id = range?.id || "other";
    counts.set(id, (counts.get(id) || 0) + 1);
  }

  if (!counts.size) return { id: "latin", label: "Latin" };
  if (counts.has("japanese") && counts.has("cjk")) counts.delete("cjk");
  if (counts.size > 1) return { id: "mixed", label: unsupportedLabels.mixed };
  const [id] = counts.keys();
  if (id === "cjk") return { id: "chinese", label: unsupportedLabels.chinese };
  const range = SCRIPT_RANGES.find((candidate) => candidate.id === id);
  return { id, label: range?.label || unsupportedLabels[id] || unsupportedLabels.other };
}

function hasNonLatinLetters(text) {
  return [...text].some(isNonLatinLetter);
}

function normalizeIndicRomanization(text, script, language) {
  let output = text;
  if (script.id === "devanagari") {
    output = output.replace(/\.N/g, "n").replace(/M/g, "n");
  } else if (script.id === "bengali" && (language === "auto" || language === "bn")) {
    output = output.replace(/v/gi, "b").replace(/(^|[^h])s(?!h)/gi, "$1sh");
  }
  return output.toLowerCase();
}

function romanizeIndic(text, script, language, sanscript) {
  const options = {
    syncope: script.id === "devanagari" && (language === "auto" || language === "hi"),
    preferred_alternates: { itrans: { A: "a", I: "i", U: "u" } },
  };
  const chunks = text.match(/[\p{L}\p{M}\p{N}]+|[^\p{L}\p{M}\p{N}]+/gu) || [];
  return chunks.map((chunk) => {
    if (!hasScript(chunk, script.id)) return chunk;
    const roman = sanscript.t(chunk, script.scheme, "itrans", options);
    return normalizeIndicRomanization(roman, script, language);
  }).join("");
}

function romanizeLine(text, language, sanscript) {
  const detected = detectScript(text);
  if (detected.id === "latin") return { text, script: detected, unsupported: false };
  const effectiveLanguage = LANGUAGE_SCRIPTS[language] && LANGUAGE_SCRIPTS[language] !== detected.id
    ? "auto"
    : language;
  const indic = INDIC_SCRIPTS.get(detected.id);
  if (indic) {
    const output = romanizeIndic(text, indic, effectiveLanguage, sanscript);
    if (!hasNonLatinLetters(output)) return { text: output, script: detected, unsupported: false };
  } else if (["cyrillic", "hangul", "greek"].includes(detected.id)) {
    const output = transliterateUnicode(text, { unknown: "\uFFFD" });
    if (!output.includes("\uFFFD") && !hasNonLatinLetters(output)) {
      return { text: output, script: detected, unsupported: false };
    }
  }
  return { text, script: detected, unsupported: true };
}

export function romanizeLyrics(source, language = "auto", sanscript) {
  if (!sanscript?.t) throw new Error("The local Indic transliteration library did not load. Reload the page and try again.");
  const pieces = String(source).split(/(\r\n|\r|\n)/);
  const unsupported = [];
  const scripts = new Set();
  let lineNumber = 0;
  const text = pieces.map((piece) => {
    if (/^(?:\r\n|\r|\n)$/.test(piece)) return piece;
    lineNumber++;
    const result = romanizeLine(piece, language, sanscript);
    if (result.script.id !== "latin") scripts.add(result.script.label);
    if (result.unsupported) unsupported.push({ line: lineNumber, script: result.script.label });
    return result.text;
  }).join("");
  return { text, unsupported, scripts: [...scripts] };
}

export function romanizeRecognizedWords(words, sanscript) {
  return words.map((word) => {
    if (!hasNonLatinLetters(word.text)) return { ...word };
    return {
      ...word,
      text: romanizeLyrics(word.text, "auto", sanscript).text,
    };
  });
}
