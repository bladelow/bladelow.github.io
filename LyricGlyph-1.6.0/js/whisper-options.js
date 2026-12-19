export const WHISPER_MODELS = [
  "Xenova/whisper-tiny",
  "Xenova/whisper-base",
  "Xenova/whisper-small",
];
export const DEFAULT_WHISPER_MODEL = "Xenova/whisper-base";

const INDIC_WHISPER_LANGUAGES = new Set([
  "hindi", "bengali", "marathi", "nepali", "punjabi", "gujarati",
  "oriya", "tamil", "telugu", "kannada", "malayalam", "assamese",
  "sinhala", "urdu",
]);

export function isIndicWhisperLanguage(language) {
  return INDIC_WHISPER_LANGUAGES.has(language);
}

export const WHISPER_LANGUAGES = [
  { value: "auto", label: "Auto-detect" },
  { value: "english", label: "English" },
  { value: "hindi", label: "Hindi" },
  { value: "bengali", label: "Bengali" },
  { value: "marathi", label: "Marathi" },
  { value: "nepali", label: "Nepali" },
  { value: "punjabi", label: "Punjabi" },
  { value: "gujarati", label: "Gujarati" },
  { value: "oriya", label: "Odia" },
  { value: "tamil", label: "Tamil" },
  { value: "telugu", label: "Telugu" },
  { value: "kannada", label: "Kannada" },
  { value: "malayalam", label: "Malayalam" },
  { value: "assamese", label: "Assamese" },
  { value: "sinhala", label: "Sinhala" },
  { value: "urdu", label: "Urdu" },
  { value: "arabic", label: "Arabic" },
  { value: "spanish", label: "Spanish" },
  { value: "french", label: "French" },
  { value: "german", label: "German" },
  { value: "portuguese", label: "Portuguese" },
  { value: "russian", label: "Russian" },
  { value: "japanese", label: "Japanese" },
  { value: "korean", label: "Korean" },
  { value: "thai", label: "Thai" },
  { value: "chinese", label: "Chinese" },
];

export const VISIBLE_ASR_LANGUAGES = ["english", "hindi"];

export function isVisibleAsrLanguage(value) {
  return VISIBLE_ASR_LANGUAGES.includes(value);
}

export function getAsrEngine(language) {
  return language === "hindi" ? "indic-conformer" : "whisper";
}

export function isWhisperLanguage(value) {
  return WHISPER_LANGUAGES.some((language) => language.value === value);
}

export function selectWhisperSettings(savedModel, savedDevice, webgpuAvailable) {
  const model = WHISPER_MODELS.includes(savedModel) ? savedModel : DEFAULT_WHISPER_MODEL;
  const device = savedDevice === "wasm" || savedDevice === "webgpu"
    ? savedDevice
    : webgpuAvailable ? "webgpu" : "wasm";
  return {
    model,
    device: device === "webgpu" && !webgpuAvailable ? "wasm" : device,
  };
}

export function buildWhisperOptions(language = "auto") {
  if (!isWhisperLanguage(language)) {
    throw new RangeError(`Unsupported Whisper language: ${language}`);
  }

  return {
    task: "transcribe",
    return_timestamps: "word",
    chunk_length_s: 30,
    ...(language === "auto" ? {} : { language }),
  };
}
