// Audio on its way to the recognizer: 16-bit PCM in, pieces short enough for one pass out.

export const SAMPLE_RATE = 16_000;
/** Longest recording taken: a hub drops a connection with more than 16 MB waiting, and this is 13 MB as base64. */
export const MAX_SECONDS = 5 * 60;
/** One recognizer pass: memory and time grow faster than the length, so longer audio is cut at a pause. */
const PIECE_SECONDS = 30;
const SEARCH_SECONDS = 10;

export function pcm16ToFloat(b: Uint8Array): Float32Array {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const out = new Float32Array(b.byteLength >> 1);
  for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true) / 32768;
  return out;
}

/** Cut long audio at the quietest moment in the last seconds of each piece. */
export function splitAtPauses(samples: Float32Array, rate = SAMPLE_RATE): Float32Array[] {
  const max = PIECE_SECONDS * rate;
  const frame = Math.round(rate * 0.2);
  const out: Float32Array[] = [];
  let from = 0;
  while (samples.length - from > max) {
    let cut = from + max;
    let quietest = Infinity;
    for (let at = from + max - SEARCH_SECONDS * rate; at + frame <= from + max; at += frame >> 1) {
      let energy = 0;
      for (let i = at; i < at + frame; i++) energy += samples[i]! * samples[i]!;
      if (energy < quietest) {
        quietest = energy;
        cut = at + (frame >> 1);
      }
    }
    out.push(samples.subarray(from, cut));
    from = cut;
  }
  out.push(samples.subarray(from));
  return out;
}
