import { expect, test } from "bun:test";
import { encodeThyraAdpcm, decodeThyraAdpcmToWav } from "./adpcm";
import { assertVoiceWav } from "./transcription";

test("TADP exact header and low-nibble-first Intel/DVI steps", () => {
  const bytes = encodeThyraAdpcm(new Int16Array([-1, 10, -20, 43]));
  expect([...bytes]).toEqual([
    84, 65, 68, 80, 1, 1, 160, 0, 4, 0, 0, 0, 255, 255, 0, 0, 0xf7, 7,
  ]);
  const wav = decodeThyraAdpcmToWav(bytes);
  assertVoiceWav(wav);
  const data = new DataView(wav.buffer, wav.byteOffset + 44);
  expect([0, 2, 4, 6].map((i) => data.getInt16(i, true))).toEqual([
    -1, 10, -20, 43,
  ]);
  expect(
    decodeThyraAdpcmToWav(encodeThyraAdpcm(Int16Array.of(-32768))).length,
  ).toBe(46);
});

test("voice-like harmonics compress 4:1 and remain intelligible", () => {
  const pcm = Int16Array.from(
    { length: 32001 },
    (_, i) => 14000 * Math.sin(i * 0.09) + 2500 * Math.sin(i * 0.35),
  );
  const adpcm = encodeThyraAdpcm(pcm);
  const wav = decodeThyraAdpcmToWav(adpcm);
  assertVoiceWav(wav);
  expect(adpcm.length).toBe(16016);
  const samples = new DataView(wav.buffer, wav.byteOffset + 44);
  let power = 0,
    noise = 0;
  pcm.forEach((v, i) => {
    power += v * v;
    noise += (samples.getInt16(i * 2, true) - v) ** 2;
  });
  expect(10 * Math.log10(power / noise)).toBeGreaterThan(30);
});

test("rejects incorrect format, index and declared lengths before allocating WAV", () => {
  const bytes = encodeThyraAdpcm(Int16Array.of(1, 2, 3, 4));
  for (const [i, value] of [
    [0, 0],
    [4, 2],
    [5, 2],
    [6, 0],
    [8, 0],
    [11, 1],
    [14, 89],
    [15, 1],
  ]) {
    const bad = bytes.slice();
    bad[i] = value;
    expect(() => decodeThyraAdpcmToWav(bad)).toThrow();
  }
  expect(() => decodeThyraAdpcmToWav(bytes.slice(0, -1))).toThrow();
  expect(() => decodeThyraAdpcmToWav(new Uint8Array(0))).toThrow();
  expect(() => encodeThyraAdpcm(new Int16Array(0))).toThrow();
});
