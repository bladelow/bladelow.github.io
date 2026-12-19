const SAMPLE_RATE = 16000;

export function planSlices(samples, targetSeconds = 27, searchSeconds = 3) {
  const slices = [];
  let start = 0;
  while (start < samples.length) {
    let end = start + targetSeconds * SAMPLE_RATE;
    if (end >= samples.length) end = samples.length;
    else {
      let best = end, bestEnergy = Infinity;
      const frame = Math.floor(SAMPLE_RATE * 0.05);
      for (let point = end - searchSeconds * SAMPLE_RATE; point <= end + searchSeconds * SAMPLE_RATE - frame; point += frame) {
        let energy = 0;
        for (let i = point; i < point + frame; i++) energy += samples[i] * samples[i];
        if (energy < bestEnergy) { bestEnergy = energy; best = point + (frame >> 1); }
      }
      end = best;
    }
    slices.push([start, end]);
    start = end;
  }
  if (slices.length > 1 && slices.at(-1)[1] - slices.at(-1)[0] < SAMPLE_RATE * 0.5) {
    const last = slices.pop();
    slices.at(-1)[1] = last[1];
  }
  return slices;
}

export function rms(samples, start, end) {
  let sum = 0;
  for (let i = start; i < end; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / Math.max(1, end - start));
}
