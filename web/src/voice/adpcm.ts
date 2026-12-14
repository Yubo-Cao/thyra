/**
 * Browser-safe Intel/DVI IMA-ADPCM ("TADP") encoder for compact 4:1 voice
 * uploads (`audio/x-thyra-adpcm`). Wire-compatible with
 * `server/src/voice/adpcm.ts` (`decodeThyraAdpcmToWav`).
 */

const INDEX_TABLE = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8];
const STEP_TABLE = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
  50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230,
  253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963,
  1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327,
  3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442,
  11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794,
  32767,
];
const MAX_SAMPLES = 4_800_000;
const MAGIC = 0x54414450; // "TADP"

function advance(predictor: number, step: number, nibble: number): number {
  let change = step >> 3;
  if (nibble & 4) change += step;
  if (nibble & 2) change += step >> 1;
  if (nibble & 1) change += step >> 2;
  return Math.max(
    -32768,
    Math.min(32767, predictor + (nibble & 8 ? -change : change)),
  );
}

function stepIndex(index: number, nibble: number): number {
  return Math.max(0, Math.min(88, index + INDEX_TABLE[nibble]!));
}

/** Encode mono 16 kHz normalized Float32 PCM samples as Thyra IMA-ADPCM. */
export function encodeVoiceAdpcm(samples: Float32Array): Uint8Array {
  const count = samples.length;
  if (!count || count > MAX_SAMPLES) {
    throw new Error("Invalid TADP sample count");
  }
  const pcm16 = new Int16Array(count);
  for (let i = 0; i < count; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]!));
    pcm16[i] =
      clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
  }
  const out = new Uint8Array(16 + (count >> 1));
  const header = new DataView(out.buffer);
  header.setUint32(0, MAGIC);
  out[4] = 1; // version
  out[5] = 1; // channels
  header.setUint16(6, 160, true); // 16000 Hz / 100
  header.setUint32(8, count, true);
  let predictor = pcm16[0]!;
  header.setInt16(12, predictor, true);
  let index = 0;
  for (let i = 1; i < count; i++) {
    const step = STEP_TABLE[index]!;
    let delta = pcm16[i]! - predictor;
    let code = delta < 0 ? 8 : 0;
    delta = Math.abs(delta);
    if (delta >= step) {
      code |= 4;
      delta -= step;
    }
    if (delta >= step >> 1) {
      code |= 2;
      delta -= step >> 1;
    }
    if (delta >= step >> 2) code |= 1;
    predictor = advance(predictor, step, code);
    index = stepIndex(index, code);
    out[16 + ((i - 1) >> 1)]! |= i & 1 ? code : code << 4;
  }
  return out;
}
