/**
 * 极简零依赖 RFC 1951 inflateRaw 实现（~3KB，兼容 Chrome 64+ / Android 8 WebView 与现代浏览器）。
 * 服务端使用 Node.js zlib.deflateRawSync 压缩，前端同步解压微秒级完成，零外部依赖。
 */

const LEN_BASE = new Uint16Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
]);
const LEN_EXTRA = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
]);
const DIST_BASE = new Uint16Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145,
  8193, 12289, 16385, 24577,
]);
const DIST_EXTRA = new Uint8Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
]);
const CL_ORDER = new Uint8Array([16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]);

interface HuffTable {
  counts: Int32Array;
  symbols: Uint16Array;
  maxBits: number;
}

function buildHuffman(lengths: Uint8Array, count: number): HuffTable {
  const counts = new Int32Array(16);
  let maxBits = 0;
  for (let i = 0; i < count; i++) {
    const l = lengths[i];
    if (l > 0) {
      counts[l]++;
      if (l > maxBits) maxBits = l;
    }
  }
  const offsets = new Int32Array(16);
  let sum = 0;
  for (let b = 1; b <= 15; b++) {
    offsets[b] = sum;
    sum += counts[b];
  }
  const symbols = new Uint16Array(sum);
  for (let i = 0; i < count; i++) {
    const l = lengths[i];
    if (l > 0) {
      symbols[offsets[l]++] = i;
    }
  }
  return { counts, symbols, maxBits };
}

// 预构建固定 Huffman 表（block type = 1）
const FIXED_LIT: HuffTable = (() => {
  const lens = new Uint8Array(288);
  lens.fill(8, 0, 144);
  lens.fill(9, 144, 256);
  lens.fill(7, 256, 280);
  lens.fill(8, 280, 288);
  return buildHuffman(lens, 288);
})();

const FIXED_DIST: HuffTable = (() => {
  const lens = new Uint8Array(32);
  lens.fill(5);
  return buildHuffman(lens, 32);
})();

export function inflateRaw(src: Uint8Array): Uint8Array {
  let pos = 0;
  let bitBuf = 0;
  let bitCnt = 0;

  let out = new Uint8Array(Math.max(4096, src.length * 4));
  let outPos = 0;

  const ensureOut = (extra: number) => {
    const need = outPos + extra;
    if (need <= out.length) return;
    let nextCap = out.length * 2;
    while (nextCap < need) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(out.subarray(0, outPos));
    out = next;
  };

  const readBits = (n: number): number => {
    while (bitCnt < n) {
      if (pos >= src.length) throw new Error("inflateRaw: unexpected EOF");
      bitBuf |= src[pos++] << bitCnt;
      bitCnt += 8;
    }
    const val = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitCnt -= n;
    return val;
  };

  const decodeSym = (tbl: HuffTable): number => {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len <= tbl.maxBits; len++) {
      code |= readBits(1);
      const c = tbl.counts[len];
      if (code - c < first) {
        return tbl.symbols[index + (code - first)];
      }
      index += c;
      first = (first + c) << 1;
      code <<= 1;
    }
    throw new Error("inflateRaw: invalid huffman code");
  };

  let bfinal = 0;
  while (!bfinal) {
    bfinal = readBits(1);
    const btype = readBits(2);

    if (btype === 0) {
      // 无压缩块：丢弃当前字节剩余位
      bitBuf = 0;
      bitCnt = 0;
      if (pos + 4 > src.length) throw new Error("inflateRaw: truncated stored block");
      const len = src[pos] | (src[pos + 1] << 8);
      pos += 4; // 跳过 len + nlen
      ensureOut(len);
      out.set(src.subarray(pos, pos + len), outPos);
      pos += len;
      outPos += len;
      continue;
    }

    let litTbl: HuffTable;
    let distTbl: HuffTable;

    if (btype === 1) {
      litTbl = FIXED_LIT;
      distTbl = FIXED_DIST;
    } else if (btype === 2) {
      const hlit = readBits(5) + 257;
      const hdist = readBits(5) + 1;
      const hclen = readBits(4) + 4;
      const clLens = new Uint8Array(19);
      for (let i = 0; i < hclen; i++) {
        clLens[CL_ORDER[i]] = readBits(3);
      }
      const clTbl = buildHuffman(clLens, 19);
      const total = hlit + hdist;
      const lens = new Uint8Array(total);
      let i = 0;
      while (i < total) {
        const sym = decodeSym(clTbl);
        if (sym < 16) {
          lens[i++] = sym;
        } else if (sym === 16) {
          const rep = readBits(2) + 3;
          const prev = i > 0 ? lens[i - 1] : 0;
          for (let r = 0; r < rep && i < total; r++) lens[i++] = prev;
        } else if (sym === 17) {
          const rep = readBits(3) + 3;
          i = Math.min(total, i + rep);
        } else if (sym === 18) {
          const rep = readBits(7) + 11;
          i = Math.min(total, i + rep);
        }
      }
      litTbl = buildHuffman(lens, hlit);
      distTbl = buildHuffman(lens.subarray(hlit), hdist);
    } else {
      throw new Error(`inflateRaw: invalid block type ${btype}`);
    }

    while (true) {
      const sym = decodeSym(litTbl);
      if (sym < 256) {
        ensureOut(1);
        out[outPos++] = sym;
      } else if (sym === 256) {
        break;
      } else {
        const li = sym - 257;
        const length = LEN_BASE[li] + (LEN_EXTRA[li] ? readBits(LEN_EXTRA[li]) : 0);
        const di = decodeSym(distTbl);
        const dist = DIST_BASE[di] + (DIST_EXTRA[di] ? readBits(DIST_EXTRA[di]) : 0);
        ensureOut(length);
        let from = outPos - dist;
        for (let k = 0; k < length; k++) {
          out[outPos++] = out[from++];
        }
      }
    }
  }

  return out.subarray(0, outPos);
}
