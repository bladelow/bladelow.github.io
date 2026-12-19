export const DEFAULT_SETTINGS = Object.freeze({
  reduceMotion: false,
  cacheModels: true,
  cacheAddonAudio: false,
  cacheEditedAudio: true,
});

export const MODEL_CACHE_OPTIONS = Object.freeze([
  { id: "whisper-tiny", label: "Whisper Tiny", match: /huggingface\.co\/Xenova\/whisper-tiny(?:[./?]|$)/i },
  { id: "whisper-base", label: "Whisper Base", match: /huggingface\.co\/Xenova\/whisper-base(?:[./?]|$)/i },
  { id: "whisper-small", label: "Whisper Small", match: /huggingface\.co\/Xenova\/whisper-small(?:[./?]|$)/i },
  { id: "hindi", label: "Hindi speech model", match: /ai4bharat-indicconformer-hi-onnx/i, cacheName: "lyricglyph-asr-models-v1" },
  { id: "vocal-separation", label: "Vocal separation (Kim Vocal 2)", match: /Kim_Vocal_2\.onnx/i, cacheName: "web-demix2-models" },
]);

export function normalizeSettings(value) {
  const settings = { ...DEFAULT_SETTINGS };
  if (!value || typeof value !== "object" || Array.isArray(value)) return settings;
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (typeof value[key] === "boolean") settings[key] = value[key];
  }
  return settings;
}

export function projectForStorage(project, settings) {
  const preferences = normalizeSettings(settings);
  return {
    ...project,
    songs: (project.songs || []).map((song) => {
      const source = song.audioCacheSource || (song.addonSourceId ? "addon" : "edited");
      const keepAudio = source === "none"
        ? false
        : source === "addon"
          ? preferences.cacheAddonAudio
          : preferences.cacheEditedAudio;
      if (keepAudio || !song.audioBlob) return song;
      const { audioBlob, ...withoutAudio } = song;
      return withoutAudio;
    }),
  };
}

export function clearSongAudioCache(project, songId = null) {
  let removed = 0;
  const songs = (project.songs || []).map((song) => {
    if ((songId && song.id !== songId) || !song.audioBlob) return song;
    const { audioBlob, ...withoutAudio } = song;
    removed++;
    return { ...withoutAudio, audioCacheSource: "none" };
  });
  return { project: { ...project, songs }, removed };
}

export async function clearModelCache(storage = globalThis.caches, model = "all") {
  if (!storage?.keys || !storage?.open) throw new Error("Cache Storage is unavailable in this browser.");
  const known = model === "all"
    ? MODEL_CACHE_OPTIONS
    : MODEL_CACHE_OPTIONS.filter((entry) => entry.id === model);
  if (!known.length) throw new Error(`Unknown model cache: ${model}`);

  let removed = 0;
  for (const cacheName of await storage.keys()) {
    const ownedCache = known.some((entry) => entry.cacheName === cacheName);
    if (!ownedCache && !/transformers/i.test(cacheName) && !/web-demix2-models/i.test(cacheName)) continue;
    const cache = await storage.open(cacheName);
    for (const request of await cache.keys()) {
      if (known.some((entry) => entry.match.test(request.url)) || (ownedCache && known.some((entry) => entry.cacheName === cacheName))) {
        if (await cache.delete(request)) removed++;
      }
    }
    if (ownedCache && (await cache.keys()).length === 0) await storage.delete(cacheName);
  }
  return removed;
}
