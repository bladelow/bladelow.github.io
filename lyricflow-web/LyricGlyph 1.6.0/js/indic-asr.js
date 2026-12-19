import { FFT } from "./fft.js";

const FFT_SIZE = 512;
const WINDOW_SIZE = 400;
const HOP_SIZE = 160;
const PREEMPHASIS = 0.97;
const SAMPLE_RATE = 16000;

function hzToMel(hz) {
  return hz < 1000 ? 3 * hz / 200 : 15 + 27 * Math.log(hz / 1000 + 1e-8) / Math.log(6.4);
}

function melToHz(mel) {
  return mel < 15 ? mel * 200 / 3 : 1000 * 6.4 ** ((mel - 15) / 27);
}

function createMelFilters() {
  const points = new Float32Array(82);
  const low = hzToMel(0), high = hzToMel(SAMPLE_RATE / 2);
  const step = Math.fround((high - low) / (points.length - 1));
  for (let i = 0; i < points.length; i++) {
    const linear = Math.fround(low + step * i);
    const fromEnd = Math.fround(high - step * (points.length - i - 1));
    points[i] = melToHz(i < points.length / 2 ? linear : fromEnd);
  }

  const filters = new Float32Array(80 * (FFT_SIZE / 2 + 1));
  for (let mel = 0; mel < 80; mel++) {
    const left = points[mel], center = points[mel + 1], right = points[mel + 2];
    const norm = 2 / (right - left);
    for (let bin = 0; bin <= FFT_SIZE / 2; bin++) {
      const hz = Math.fround(bin * (SAMPLE_RATE / FFT_SIZE));
      const up = (hz - left) / (center - left);
      const down = (right - hz) / (right - center);
      filters[mel * (FFT_SIZE / 2 + 1) + bin] = Math.max(0, Math.min(up, down)) * norm;
    }
  }
  return filters;
}

const MEL_FILTERS = createMelFilters();

export function createNemoFeatures(samples) {
  if (!(samples instanceof Float32Array) || samples.length < HOP_SIZE) {
    throw new RangeError("Hindi transcription needs at least 0.01 seconds of audio.");
  }

  const validFrames = Math.floor(samples.length / HOP_SIZE);
  const frames = validFrames + 1;
  const fft = new FFT(FFT_SIZE);
  const real = new Float64Array(FFT_SIZE);
  const imag = new Float64Array(FFT_SIZE);
  const spectrum = new Float64Array(FFT_SIZE / 2 + 1);
  const window = new Float64Array(WINDOW_SIZE);
  for (let i = 0; i < WINDOW_SIZE; i++) window[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (WINDOW_SIZE - 1));

  const logMels = new Float32Array(frames * 80);
  for (let frame = 0; frame < frames; frame++) {
    for (let i = 0; i < FFT_SIZE; i++) {
      const sampleIndex = frame * HOP_SIZE - FFT_SIZE / 2 + i;
      const sample = sampleIndex < 0 || sampleIndex >= samples.length
        ? 0
        : samples[sampleIndex] - PREEMPHASIS * (sampleIndex > 0 ? samples[sampleIndex - 1] : 0);
      const windowIndex = i - (FFT_SIZE - WINDOW_SIZE) / 2;
      real[i] = windowIndex < 0 || windowIndex >= WINDOW_SIZE ? 0 : sample * window[windowIndex];
      imag[i] = 0;
    }
    fft.transform(real, imag);
    for (let bin = 0; bin < spectrum.length; bin++) {
      spectrum[bin] = real[bin] * real[bin] + imag[bin] * imag[bin];
    }
    for (let mel = 0; mel < 80; mel++) {
      let energy = 0;
      const filterOffset = mel * spectrum.length;
      for (let bin = 0; bin < spectrum.length; bin++) energy += spectrum[bin] * MEL_FILTERS[filterOffset + bin];
      logMels[frame * 80 + mel] = Math.log(energy + 2 ** -24);
    }
  }

  const features = new Float32Array(80 * frames);
  for (let mel = 0; mel < 80; mel++) {
    let mean = 0;
    for (let frame = 0; frame < validFrames; frame++) mean += logMels[frame * 80 + mel];
    mean /= validFrames;
    let variance = 0;
    for (let frame = 0; frame < validFrames; frame++) {
      const delta = logMels[frame * 80 + mel] - mean;
      variance += delta * delta;
    }
    variance /= Math.max(1, validFrames - 1);
    const scale = Math.sqrt(variance) + 1e-5;
    for (let frame = 0; frame < validFrames; frame++) {
      features[mel * frames + frame] = (logMels[frame * 80 + mel] - mean) / scale;
    }
  }
  return { features, frames, validFrames };
}

export function parseIndicVocabulary(text) {
  const tokens = [];
  let blankIndex = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    const match = /^(.*) (\d+)$/.exec(line);
    if (!match) throw new Error("The Hindi model vocabulary file is invalid.");
    const token = match[1];
    const id = Number(match[2]);
    if (!Number.isSafeInteger(id) || id < 0 || tokens[id] !== undefined) {
      throw new Error("The Hindi model vocabulary contains invalid token IDs.");
    }
    tokens[id] = token.replaceAll("\u2581", " ");
    if (token === "<blk>") blankIndex = id;
  }
  if (!tokens.length || tokens.some((token) => token === undefined)) {
    throw new Error("The Hindi model vocabulary is incomplete.");
  }
  return { tokens, blankIndex };
}

export function decodeIndicCtc(logits, dims, vocabulary, offset = 0, duration = Infinity, frameLimit = Infinity) {
  if (!Array.isArray(dims) || dims.length !== 3 || dims[0] !== 1) {
    throw new Error("The Hindi model returned an unsupported output shape.");
  }
  let frameCount, classCount, transposed = false;
  if (dims[2] === vocabulary.tokens.length || dims[2] === vocabulary.tokens.length + 1) {
    frameCount = Math.min(dims[1], frameLimit); classCount = dims[2];
  } else if (dims[1] === vocabulary.tokens.length || dims[1] === vocabulary.tokens.length + 1) {
    frameCount = Math.min(dims[2], frameLimit); classCount = dims[1]; transposed = true;
  } else {
    throw new Error("The Hindi model output does not match its vocabulary.");
  }
  const blankIndex = vocabulary.blankIndex ?? (classCount === vocabulary.tokens.length + 1 ? vocabulary.tokens.length : 0);
  const tokenAt = (frame, id) => logits[transposed ? id * frameCount + frame : frame * classCount + id];
  const decoded = [];
  let previous = blankIndex;
  let activeToken = null;
  const step = 0.04;
  const flushToken = (endFrame) => {
    if (activeToken) decoded.push({ ...activeToken, end: offset + Math.min(duration, endFrame * step) });
    activeToken = null;
  };

  for (let frame = 0; frame < frameCount; frame++) {
    let bestId = 0, bestScore = -Infinity;
    for (let id = 0; id < classCount; id++) {
      const score = tokenAt(frame, id);
      if (score > bestScore) { bestScore = score; bestId = id; }
    }
    if (bestId !== previous) {
      if (previous !== blankIndex) flushToken(frame);
      if (bestId !== blankIndex && bestId < vocabulary.tokens.length) {
        activeToken = { piece: vocabulary.tokens[bestId], start: offset + frame * step };
      }
    }
    previous = bestId;
  }
  if (previous !== blankIndex) flushToken(frameCount);

  const words = [];
  let current = null;
  const flushWord = () => {
    if (current?.text.trim()) words.push({
      text: current.text.trim(),
      start: current.start,
      end: Math.min(offset + duration, Math.max(current.start + step, current.end)),
      probability: null,
    });
    current = null;
  };
  for (const token of decoded) {
    if (token.piece.startsWith(" ")) {
      flushWord();
      const text = token.piece.trimStart();
      if (!text) continue;
      current = { text, start: token.start, end: token.end };
    } else if (current) {
      current.text += token.piece;
      current.end = token.end;
    } else if (token.piece.trim()) {
      current = { text: token.piece.trim(), start: token.start, end: token.end };
    }
  }
  flushWord();
  return words;
}
