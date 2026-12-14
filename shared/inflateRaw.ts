/**
 * Synchronous, zero-dependency RFC 1951 raw DEFLATE (`inflateRaw`) decoder for
 * browser and server environments. Enforces a strict output size cap so
 * malformed or zip-bomb payloads fail fast without unbounded allocation.
 */

export const DEFAULT_MAX_INFLATE_OUTPUT = 2 * 1024 * 1024;

// RFC 1951 §3.2.5 length base & extra-bit tables (symbols 257..285).
const LEN_BASE = new Uint16Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67,
  83, 99, 115, 131, 163, 195, 227, 258,
]);
const LEN_EXTRA = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5,
  5, 5, 0,
]);

// RFC 1951 §3.2.5 distance base & extra-bit tables (symbols 0..29).
const DIST_BASE = new Uint16Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769,
  1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
]);
const DIST_EXTRA = new Uint8Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11,
  11, 12, 12, 13, 13,
]);

// RFC 1951 §3.2.7 code-length alphabet permutation order.
const CODE_LEN_ORDER = new Uint8Array([
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
]);

interface HuffmanTable {
  /** Packed entry: (bitLength << 16) | symbol. 0 means invalid code. */
  table: Int32Array;
  maxBits: number;
  mask: number;
}

function buildHuffman(
  lengths: Uint8Array,
  count: number,
  maxAllowedBits = 15,
): HuffmanTable {
  const blCount = new Int32Array(maxAllowedBits + 1);
  let maxBits = 0;
  for (let i = 0; i < count; i++) {
    const len = lengths[i]!;
    if (len > maxAllowedBits)
      throw new Error("Invalid DEFLATE Huffman code length");
    if (len > 0) {
      blCount[len]!++;
      if (len > maxBits) maxBits = len;
    }
  }
  if (maxBits === 0) {
    // Valid for an unused distance tree in a literal-only dynamic block.
    return { table: new Int32Array(1), maxBits: 1, mask: 0 };
  }
  // Check for over-subscribed code space.
  let left = 1;
  for (let bits = 1; bits <= maxBits; bits++) {
    left <<= 1;
    left -= blCount[bits]!;
    if (left < 0) throw new Error("Over-subscribed DEFLATE Huffman tree");
  }
  const nextCode = new Int32Array(maxBits + 1);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]!) << 1;
    nextCode[bits] = code;
  }
  const size = 1 << maxBits;
  const table = new Int32Array(size);
  for (let sym = 0; sym < count; sym++) {
    const len = lengths[sym]!;
    if (len === 0) continue;
    let c = nextCode[len]!++;
    // Reverse `len` bits for LSB-first lookup.
    let rev = 0;
    for (let b = 0; b < len; b++) {
      rev = (rev << 1) | (c & 1);
      c >>>= 1;
    }
    const entry = (len << 16) | sym;
    const step = 1 << len;
    for (let idx = rev; idx < size; idx += step) {
      table[idx] = entry;
    }
  }
  return { table, maxBits, mask: size - 1 };
}

// Prebuilt fixed Huffman tables (RFC 1951 §3.2.6).
const FIXED_LIT_LEN: HuffmanTable = (() => {
  const lengths = new Uint8Array(288);
  lengths.fill(8, 0, 144);
  lengths.fill(9, 144, 256);
  lengths.fill(7, 256, 280);
  lengths.fill(8, 280, 288);
  return buildHuffman(lengths, 288, 9);
})();

const FIXED_DIST: HuffmanTable = (() => {
  const lengths = new Uint8Array(32);
  lengths.fill(5);
  return buildHuffman(lengths, 32, 5);
})();

/** Inflate an RFC 1951 raw DEFLATE byte stream synchronously. */
export function inflateRaw(
  input: Uint8Array,
  maxOutput = DEFAULT_MAX_INFLATE_OUTPUT,
): Uint8Array {
  let bytePos = 0;
  let bitBuf = 0;
  let bitCount = 0;

  function fill(need: number) {
    while (bitCount < need) {
      if (bytePos >= input.length) throw new Error("Truncated DEFLATE stream");
      bitBuf |= input[bytePos++]! << bitCount;
      bitCount += 8;
    }
  }

  function readBits(n: number): number {
    if (n === 0) return 0;
    fill(n);
    const val = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitCount -= n;
    return val;
  }

  function decodeSymbol(h: HuffmanTable): number {
    // Load up to maxBits (or whatever remains in input).
    while (bitCount < h.maxBits && bytePos < input.length) {
      bitBuf |= input[bytePos++]! << bitCount;
      bitCount += 8;
    }
    const entry = h.table[bitBuf & h.mask]!;
    if (entry === 0) throw new Error("Invalid DEFLATE Huffman code");
    const len = entry >>> 16;
    if (len > bitCount) throw new Error("Truncated DEFLATE Huffman code");
    bitBuf >>>= len;
    bitCount -= len;
    return entry & 0xffff;
  }

  let out = new Uint8Array(
    Math.min(maxOutput, Math.max(256, input.length * 4)),
  );
  let outPos = 0;

  function reserve(extra: number) {
    const needed = outPos + extra;
    if (needed > maxOutput) throw new Error("DEFLATE output too large");
    if (needed <= out.length) return;
    let nextLen = out.length || 256;
    while (nextLen < needed) nextLen *= 2;
    const next = new Uint8Array(Math.min(maxOutput, nextLen));
    next.set(out.subarray(0, outPos));
    out = next;
  }

  let finalBlock = 0;
  while (!finalBlock) {
    finalBlock = readBits(1);
    const btype = readBits(2);
    if (btype === 0) {
      // Uncompressed stored block: discard remaining bits in current byte.
      const discard = bitCount & 7;
      if (discard > 0) {
        bitBuf >>>= discard;
        bitCount -= discard;
      }
      // Rewind any whole unread bytes that were buffered into bitBuf.
      const bufferedBytes = bitCount >>> 3;
      bytePos -= bufferedBytes;
      bitBuf = 0;
      bitCount = 0;
      if (bytePos + 4 > input.length)
        throw new Error("Truncated DEFLATE stored header");
      const len = input[bytePos]! | (input[bytePos + 1]! << 8);
      const nlen = input[bytePos + 2]! | (input[bytePos + 3]! << 8);
      bytePos += 4;
      if ((len ^ nlen) !== 0xffff)
        throw new Error("Corrupt DEFLATE stored block length");
      if (bytePos + len > input.length)
        throw new Error("Truncated DEFLATE stored block");
      reserve(len);
      out.set(input.subarray(bytePos, bytePos + len), outPos);
      bytePos += len;
      outPos += len;
      continue;
    }

    let litLenTable: HuffmanTable;
    let distTable: HuffmanTable;

    if (btype === 1) {
      litLenTable = FIXED_LIT_LEN;
      distTable = FIXED_DIST;
    } else if (btype === 2) {
      const hlit = readBits(5) + 257;
      const hdist = readBits(5) + 1;
      const hclen = readBits(4) + 4;
      if (hlit > 286 || hdist > 30)
        throw new Error("Invalid DEFLATE dynamic header");
      const codeLens = new Uint8Array(19);
      for (let i = 0; i < hclen; i++) {
        codeLens[CODE_LEN_ORDER[i]!] = readBits(3);
      }
      const codeLenTable = buildHuffman(codeLens, 19, 7);
      const total = hlit + hdist;
      const lengths = new Uint8Array(total);
      let idx = 0;
      while (idx < total) {
        const sym = decodeSymbol(codeLenTable);
        if (sym < 16) {
          lengths[idx++] = sym;
        } else if (sym === 16) {
          if (idx === 0) throw new Error("Invalid DEFLATE repeat code");
          const repeat = readBits(2) + 3;
          if (idx + repeat > total)
            throw new Error("DEFLATE code-length overflow");
          lengths.fill(lengths[idx - 1]!, idx, idx + repeat);
          idx += repeat;
        } else if (sym === 17) {
          const repeat = readBits(3) + 3;
          if (idx + repeat > total)
            throw new Error("DEFLATE code-length overflow");
          idx += repeat; // already 0
        } else if (sym === 18) {
          const repeat = readBits(7) + 11;
          if (idx + repeat > total)
            throw new Error("DEFLATE code-length overflow");
          idx += repeat; // already 0
        } else {
          throw new Error("Invalid DEFLATE code-length symbol");
        }
      }
      if (lengths[256] === 0)
        throw new Error("Missing DEFLATE end-of-block symbol");
      litLenTable = buildHuffman(lengths, hlit, 15);
      distTable = buildHuffman(lengths.subarray(hlit), hdist, 15);
    } else {
      throw new Error("Reserved DEFLATE block type");
    }

    while (true) {
      const sym = decodeSymbol(litLenTable);
      if (sym < 256) {
        reserve(1);
        out[outPos++] = sym;
      } else if (sym === 256) {
        break;
      } else {
        const lenIdx = sym - 257;
        if (lenIdx >= LEN_BASE.length)
          throw new Error("Invalid DEFLATE length symbol");
        const length = LEN_BASE[lenIdx]! + readBits(LEN_EXTRA[lenIdx]!);
        const distSym = decodeSymbol(distTable);
        if (distSym >= DIST_BASE.length)
          throw new Error("Invalid DEFLATE distance symbol");
        const distance = DIST_BASE[distSym]! + readBits(DIST_EXTRA[distSym]!);
        if (distance > outPos)
          throw new Error("DEFLATE distance exceeds output window");
        reserve(length);
        let src = outPos - distance;
        for (let k = 0; k < length; k++) {
          out[outPos++] = out[src++]!;
        }
      }
    }
  }

  return out.subarray(0, outPos);
}
