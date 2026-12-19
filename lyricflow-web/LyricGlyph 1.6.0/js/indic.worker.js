import { planSlices, rms } from "./asr-audio-utils.js";
import { createNemoFeatures, decodeIndicCtc, parseIndicVocabulary } from "./indic-asr.js";

const MODEL_REVISION = "8960b8611af5b8c375d442d52907360176410c8b";
const MODEL_URL = `https://huggingface.co/OpenVoiceOS-Model-Exports/ai4bharat-indicconformer-hi-onnx/resolve/${MODEL_REVISION}/model.int8.onnx`;
const VOCAB_URL = `https://huggingface.co/OpenVoiceOS-Model-Exports/ai4bharat-indicconformer-hi-onnx/resolve/${MODEL_REVISION}/vocab.txt`;
const SAMPLE_RATE = 16000;
const MODEL_CACHE = "lyricglyph-asr-models-v1";

const post = (pct, msg) => self.postMessage({ type: "progress", pct, msg });

async function fetchAsset(url, label) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Could not download ${label} (HTTP ${response.status}).`);
  return response;
}

async function loadModelBytes(cacheModels) {
  if (!cacheModels || !globalThis.caches) {
    post(-1, "Downloading the Hindi model (~138 MB)...");
    return (await fetchAsset(MODEL_URL, "the Hindi speech model")).arrayBuffer();
  }
  const cache = await caches.open(MODEL_CACHE);
  const cached = await cache.match(MODEL_URL);
  if (cached) {
    post(-1, "Loading the saved Hindi model...");
    return cached.arrayBuffer();
  }
  post(-1, "Downloading the Hindi model (~138 MB)...");
  const response = await fetchAsset(MODEL_URL, "the Hindi speech model");
  try {
    await cache.put(MODEL_URL, response.clone());
  } catch (error) {
    if (error?.name !== "QuotaExceededError") throw error;
    post(-1, "Model storage is full. Using this download for the current session...");
  }
  return response.arrayBuffer();
}

self.onmessage = async (event) => {
  if (event.data?.type !== "run") return;
  const samples = event.data.samples;
  let session;
  try {
    if (!(samples instanceof Float32Array) || !samples.length) throw new Error("No audio samples were provided.");

    post(-1, "Loading Hindi speech engine...");
    const ort = await import("https://cdn.jsdelivr.net/npm/onnxruntime-web@1.29.0/dist/ort.min.mjs");
    ort.env.wasm.wasmPaths = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.29.0/dist/";
    ort.env.wasm.numThreads = 1;

    const modelBytes = await loadModelBytes(event.data.cacheModels !== false);
    post(-1, "Loading the Hindi model in your browser...");
    session = await ort.InferenceSession.create(modelBytes, {
      executionProviders: ["wasm"],
      graphOptimizationLevel: "all",
    });

    const vocabResponse = await fetchAsset(VOCAB_URL, "the Hindi model vocabulary");
    const vocabulary = parseIndicVocabulary(await vocabResponse.text());
    const slices = planSlices(samples);
    const words = [];
    for (let i = 0; i < slices.length; i++) {
      const [start, end] = slices[i];
      if (rms(samples, start, end) < 1e-4) continue;
      post(Math.round(i / slices.length * 100), `Listening in Hindi... ${i + 1}/${slices.length}`);
      const { features, frames, validFrames } = createNemoFeatures(samples.subarray(start, end));
      const inputs = {
        audio_signal: new ort.Tensor("float32", features, [1, 80, frames]),
      };
      if (session.inputNames.includes("length")) {
        inputs.length = new ort.Tensor("int64", BigInt64Array.of(BigInt(validFrames)), [1]);
      }
      const outputName = session.outputNames.includes("logprobs") ? "logprobs" : session.outputNames[0];
      const result = await session.run(inputs);
      const logits = result[outputName];
      if (!logits) throw new Error("The Hindi model did not return speech scores.");
      const expectedFrames = Math.ceil(validFrames / 4);
      words.push(...decodeIndicCtc(
        logits.data,
        [...logits.dims],
        vocabulary,
        start / SAMPLE_RATE,
        (end - start) / SAMPLE_RATE,
        expectedFrames,
      ));
    }
    post(100, `Finished: ${words.length} words heard.`);
    self.postMessage({ type: "done", words });
  } catch (error) {
    self.postMessage({ type: "error", message: String(error?.message || error) });
  } finally {
    if (session) await session.release();
  }
};
