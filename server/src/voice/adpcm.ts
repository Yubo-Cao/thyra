// Intel/DVI IMA-ADPCM, one predictor per segment, low nibble first.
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
const MAGIC = 0x54414450; // TADP

function advance(predictor: number, step: number, nibble: number) {
  let change = step >> 3;
  if (nibble & 4) change += step;
  if (nibble & 2) change += step >> 1;
  if (nibble & 1) change += step >> 2;
  return Math.max(
    -32768,
    Math.min(32767, predictor + (nibble & 8 ? -change : change)),
  );
}

function stepIndex(index: number, nibble: number) {
  return Math.max(0, Math.min(88, index + INDEX_TABLE[nibble]));
}

export function encodeThyraAdpcm(pcm16: Int16Array) {
  const count = pcm16.length;
  if (!count || count > MAX_SAMPLES)
    throw new Error("Invalid TADP sample count");
  const out = new Uint8Array(16 + (count >> 1));
  const header = new DataView(out.buffer);
  header.setUint32(0, MAGIC);
  out[4] = out[5] = 1;
  header.setUint16(6, 160, true);
  header.setUint32(8, count, true);
  let predictor = pcm16[0];
  header.setInt16(12, predictor, true);
  let index = 0;
  for (let i = 1; i < count; i++) {
    const step = STEP_TABLE[index];
    let delta = pcm16[i] - predictor;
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
    out[16 + ((i - 1) >> 1)] |= i & 1 ? code : code << 4;
  }
  return out;
}

export function decodeThyraAdpcmToWav(bytes: Uint8Array): Uint8Array {
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    bytes.length < 16 ||
    header.getUint32(0) !== MAGIC ||
    bytes[4] !== 1 ||
    bytes[5] !== 1 ||
    header.getUint16(6, true) !== 160 ||
    bytes[14] > 88 ||
    bytes[15]
  )
    throw new Error("Invalid TADP header");
  const count = header.getUint32(8, true);
  if (!count || count > MAX_SAMPLES || bytes.length !== 16 + (count >> 1))
    throw new Error("Invalid TADP sample count or body length");
  const wav = Buffer.alloc(44 + count * 2);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(count * 2, 40);
  let predictor = header.getInt16(12, true);
  let index = bytes[14];
  wav.writeInt16LE(predictor, 44);
  for (let i = 1; i < count; i++) {
    const packed = bytes[16 + ((i - 1) >> 1)];
    const code = i & 1 ? packed & 15 : packed >> 4;
    predictor = advance(predictor, STEP_TABLE[index], code);
    index = stepIndex(index, code);
    wav.writeInt16LE(predictor, 44 + 2 * i);
  }
  return wav;
}
