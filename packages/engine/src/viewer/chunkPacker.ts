import zlib from "zlib";
import { endianness } from "node:os";
import { Vec3 } from "vec3";
import type { VersionVisualMap } from "./blockVisuals";

/**
 * 极简二进制区块打包器：
 * 格式（zlib.deflateRaw 压缩前）：
 *   Header (12 bytes):
 *     cx: i32LE (区块坐标 x = floor(worldX / 16))
 *     cz: i32LE (区块坐标 z = floor(worldZ / 16))
 *     minY: i16LE
 *     sectionCount: u16LE
 *   Repeated sectionCount times:
 *     sy: i16LE          (section 世界 Y 起点，16 的倍数)
 *     paletteLen: u16LE  (局部调色板长度，>= 1)
 *     bits: u8           (0 / 1 / 2 / 4 / 8 / 16；bits=0 表示整段单一 visualId，无 data 区)
 *     palette: u16LE[paletteLen]
 *     data: ceil(4096 * bits / 8) bytes（小端位流，顺序 y*256 + z*16 + x）
 */

// 复用临时缓冲区（单线程 Node.js 安全，避免频繁 GC）
const tmpVisuals = new Uint16Array(4096);
const tmpLocalIdx = new Uint16Array(4096);
const tmpPalette = new Uint16Array(256);
let tmpV2L = new Int16Array(2048).fill(-1);
const tmpPos = new Vec3(0, 0, 0);

function ensureV2LCapacity(vid: number): void {
  if (vid < tmpV2L.length) return;
  let nextLen = tmpV2L.length;
  while (nextLen <= vid) nextLen *= 2;
  const next = new Int16Array(nextLen).fill(-1);
  next.set(tmpV2L);
  tmpV2L = next;
}

export function getVisualIdAt(column: any, x: number, y: number, z: number, visualMap: VersionVisualMap): number {
  tmpPos.x = x & 15;
  tmpPos.y = y;
  tmpPos.z = z & 15;
  let sid = 0;
  try {
    if (typeof column.getBlockStateId === "function") {
      sid = column.getBlockStateId(tmpPos) | 0;
    } else if (typeof column.getBlockType === "function") {
      const t = column.getBlockType(tmpPos) | 0;
      const d = typeof column.getBlockData === "function" ? column.getBlockData(tmpPos) | 0 : 0;
      sid = (t << 4) | (d & 15);
    }
  } catch {
    return 0;
  }
  if (sid <= 0 || sid >= visualMap.stateToVisual.length) return 0;
  return visualMap.stateToVisual[sid] || 0;
}

export function resolveBlockUpdateVisualId(
  block: any,
  visualMap: VersionVisualMap,
): number {
  if (!block) return 0;
  const sid =
    typeof block.stateId === "number"
      ? block.stateId
      : typeof block.type === "number"
        ? (block.type << 4) | ((block.metadata ?? 0) & 15)
        : 0;
  if (sid > 0 && sid < visualMap.stateToVisual.length) {
    const v = visualMap.stateToVisual[sid];
    if (v !== undefined) return v;
  }
  if (typeof block.name === "string") {
    return visualMap.nameToVisual.get(block.name) ?? 0;
  }
  return 0;
}

function bitsForPalette(len: number): number {
  if (len <= 1) return 0;
  if (len <= 2) return 1;
  if (len <= 4) return 2;
  if (len <= 16) return 4;
  if (len <= 256) return 8;
  return 16;
}

interface StateReader {
  capacity: number;
  data: Uint32Array;
  bitsPerValue?: number;
  valueMask?: number;
  valuesPerLong?: number;
  get(index: number): number;
}

type NativeOperation = (packet: ArrayBuffer) => ArrayBuffer | undefined;

interface NativeViewer {
  packSection?: NativeOperation;
  packWideSection?: NativeOperation;
  deflateRaw?: NativeOperation;
}

function loadNativeViewer(): NativeViewer | undefined {
  if (process.env.STEVEDECK_VIEWER_PACK !== "rust" || endianness() !== "LE") return;
  try {
    return require(`../../native/block-scan/${process.platform}-${process.arch}.node`);
  } catch { return; }
}

function createNativePack(pack: NativeOperation | undefined, maxBits: 4 | 8) {
  if (typeof pack !== "function") return;
  const dataStart = 1 + (1 << maxBits);
  const packet = new Uint32Array(dataStart + 128 * maxBits);
  const packed = Buffer.from(packet.buffer, dataStart * 4);
  return (reader: StateReader, lookup: Uint16Array, isOpaque: Uint8Array, sy: number): Buffer | number | undefined => {
    const width = reader.bitsPerValue!;
    const capacity = 1 << width;
    const stride = maxBits === 4 ? 0 : reader.valuesPerLong ?? 0;
    packet[0] = width | (stride << 8);
    for (let index = 0; index < capacity; index++) {
      const visual = lookup[index];
      packet[index + 1] = visual | (isOpaque[visual] ? 0x10000 : 0);
    }
    packet.set(reader.data, dataStart);
    try {
      if (pack(packet.buffer) !== packet.buffer) return;
    } catch { return; }
    const count = packet[0];
    if (count < 1 || count > capacity) return;
    for (let index = 1; index <= count; index++) if (packet[index] > 65535) return;
    if (count === 1) return packet[1];
    const bits = bitsForPalette(count);
    const offset = 5 + count * 2;
    const output = Buffer.allocUnsafe(offset + bits * 512);
    output.writeInt16LE(sy, 0);
    output.writeUInt16LE(count, 2);
    output[4] = bits;
    for (let index = 0; index < count; index++) output.writeUInt16LE(packet[index + 1], 5 + index * 2);
    packed.copy(output, offset, 0, bits * 512);
    return output;
  };
}

function createNativeDeflate(deflate?: NativeOperation) {
  if (typeof deflate !== "function" || process.env.STEVEDECK_VIEWER_DEFLATE === "node") return;
  let scratch: Buffer | undefined;
  return (header: Buffer, sections: Buffer[]): Buffer | undefined => {
    let size = header.length;
    for (const section of sections) size += section.length;
    if (size > 512 * 1024) return;
    const needed = 8 + size * 2 + 1024;
    if (!scratch || scratch.length < needed) {
      let capacity = 16 * 1024;
      while (capacity < size) capacity *= 2;
      scratch = Buffer.from(new ArrayBuffer(8 + capacity * 2 + 1024));
    }
    const packet = scratch;
    packet.writeUInt32LE(size, 0);
    packet.writeUInt32LE(0, 4);
    let offset = 8 + header.copy(packet, 8);
    for (const section of sections) offset += section.copy(packet, offset);
    try {
      if (deflate(packet.buffer) !== packet.buffer) return;
      const written = packet.readUInt32LE(4);
      if (written < 2 || written > size + 1024 || packet.readUInt32LE(0) !== size) return;
      return Buffer.from(packet.subarray(offset, offset + written));
    } catch { return; }
  };
}

const viewerAddon = loadNativeViewer();
const nativePack = createNativePack(viewerAddon?.packSection, 4);
const nativeWidePack = createNativePack(viewerAddon?.packWideSection, 8);
const nativeDeflate = createNativeDeflate(viewerAddon?.deflateRaw);
export const viewerPackBackend = nativePack ? "rust" : "js";
export const viewerWidePackBackend = nativeWidePack ? "rust" : "js";
export const viewerDeflateBackend = nativeDeflate ? "rust" : "node";

function readIndexedSection(reader: StateReader, lookup: Uint16Array, isOpaque: Uint8Array, sy: number): number | Buffer {
  const bits = reader.bitsPerValue;
  if ((bits === 4 || bits === 8) && reader.valueMask === (1 << bits) - 1 &&
      reader.data.length === 128 * bits && (reader.valuesPerLong == null || reader.valuesPerLong === 64 / bits) &&
      reader.constructor?.name === "BitArray" && !Object.hasOwn(reader, "get") && lookup.length > reader.valueMask) {
    const words = reader.data;
    const mask = reader.valueMask;
    const firstId = words[0] & mask;
    const repeated = Math.imul(firstId, bits === 4 ? 0x11111111 : 0x01010101) >>> 0;
    let prefix = 0;
    while (prefix < words.length && words[prefix] === repeated) prefix++;
    if (prefix === words.length) return lookup[firstId];
    const pack = bits === 4 ? nativePack : nativeWidePack;
    if (pack && !isOpaque[0]) {
      const packed = pack(reader, lookup, isOpaque, sy);
      if (packed !== undefined) return packed;
    }
    const first = lookup[firstId];
    let changed = 0;
    let offset = prefix * (32 / bits);
    if (offset) tmpVisuals.fill(first, 0, offset);
    for (let index = prefix; index < words.length; index++) {
      const word = words[index];
      for (let shift = 0; shift < 32; shift += bits) {
        const visual = lookup[(word >>> shift) & mask];
        tmpVisuals[offset++] = visual;
        changed |= first ^ visual;
      }
    }
    return changed ? -1 : first;
  }
  if (nativeWidePack && (bits === 5 || bits === 6 || bits === 7) && !isOpaque[0] &&
      reader.valueMask === (1 << bits) - 1 && lookup.length > reader.valueMask &&
      reader.constructor?.name === "BitArray" && !Object.hasOwn(reader, "get")) {
    const stride = reader.valuesPerLong;
    const expected = stride == null ? 128 * bits : 2 * Math.ceil(4096 / stride);
    if ((stride == null || stride === Math.floor(64 / bits)) && reader.data.length === expected) {
      const packed = nativeWidePack(reader, lookup, isOpaque, sy);
      if (packed !== undefined) return packed;
    }
  }
  const first = lookup[reader.get(0)] || 0;
  tmpVisuals[0] = first;
  let changed = 0;
  for (let index = 1; index < 4096; index++) {
    const visual = lookup[reader.get(index)] || 0;
    tmpVisuals[index] = visual;
    changed |= first ^ visual;
  }
  return changed ? -1 : first;
}

function readSection(section: any, visualMap: VersionVisualMap, sy: number): number | Buffer | undefined {
  const states = visualMap.stateToVisual;
  const data = section?.data;
  if (!data) return;
  if (Buffer.isBuffer(data) && data.length >= 8192 && typeof section.getBlockStateId === "function") {
    const first = states[data.readUInt16LE(0)] || 0;
    let changed = 0;
    for (let index = 0; index < 4096; index++) {
      const visual = states[data.readUInt16LE(index * 2)] || 0;
      tmpVisuals[index] = visual;
      changed |= first ^ visual;
    }
    return changed ? -1 : first;
  }
  const modern = typeof section.get === "function" && typeof data.get === "function";
  if (modern && data.capacity === 4096 && Number.isInteger(data.value) && !data.data) {
    return states[data.value] || 0;
  }
  if (!modern && typeof section.getBlock !== "function") return;
  const reader = modern ? data.data : data;
  if (reader?.capacity !== 4096 || typeof reader.get !== "function" || !(reader.data instanceof Uint32Array)) return;
  const palette = modern ? data.palette : section.palette;
  if (palette == null) return readIndexedSection(reader, states, visualMap.isOpaque, sy);
  if (!Array.isArray(palette) || !palette.length || palette.length > tmpPalette.length) return;
  const first = states[palette[0]] || 0;
  let changed = 0;
  for (let index = 0; index < palette.length; index++) {
    const visual = states[palette[index]] || 0;
    tmpPalette[index] = visual;
    changed |= first ^ visual;
  }
  if (!changed) return first;
  tmpPalette.fill(0, palette.length);
  return readIndexedSection(reader, tmpPalette, visualMap.isOpaque, sy);
}

function scanSection(column: any, sy: number, visualMap: VersionVisualMap): number {
  let changed = 0;
  for (let index = 0; index < 4096; index++) {
    const visual = getVisualIdAt(column, index & 15, sy + (index >> 8), (index >> 4) & 15, visualMap);
    tmpVisuals[index] = visual;
    changed |= tmpVisuals[0] ^ visual;
  }
  return changed ? -1 : tmpVisuals[0];
}

/**
 * 将一个 prismarine-chunk column 编码为 deflateRaw 压缩二进制 Buffer。
 * 若整个区块为空（无任何非空气方块），仍返回 0-section 头以便客户端清除旧区块。
 */
export function packChunkColumn(
  cx: number,
  cz: number,
  column: any,
  visualMap: VersionVisualMap,
): Buffer {
  const minY = typeof column?.minY === "number" ? column.minY : 0;
  const worldHeight = typeof column?.worldHeight === "number" ? column.worldHeight : 256;
  const numSections = Math.floor(worldHeight / 16);
  const sectionsArr = Array.isArray(column?.sections) ? column.sections : null;
  const directRead = sectionsArr && !Object.hasOwn(column, "getBlockStateId") &&
    typeof column.getBlockStateId === "function" && !visualMap.stateToVisual[0];
  const isOpaque = visualMap.isOpaque;

  const encodedSections: Buffer[] = [];

  for (let si = 0; si < numSections; si++) {
    // 空 section 快速跳过（0 开销）
    if (sectionsArr && !sectionsArr[si]) continue;

    const sy = minY + si * 16;
    let uniform: number | undefined;
    if (directRead) {
      try {
        const result = readSection(sectionsArr[si], visualMap, sy);
        if (Buffer.isBuffer(result)) {
          encodedSections.push(result);
          continue;
        }
        uniform = result;
      } catch {}
    }
    uniform ??= scanSection(column, sy, visualMap);
    if (uniform === 0) continue;
    if (uniform > 0) {
      const single = Buffer.allocUnsafe(7);
      single.writeInt16LE(sy, 0);
      single.writeUInt16LE(1, 2);
      single[4] = 0;
      single.writeUInt16LE(uniform, 5);
      encodedSections.push(single);
      continue;
    }

    // 内部完全不可见实心体归并（仅替换 1..14 内部且 6 邻居全为实心的方块）：
    // 绝不影响任何可见表面或边界剔除，同时把地下实心矿石/杂岩压成与外壳一致的单一颜色，deflate 体积骤降！
    let fillVisual = isOpaque[tmpVisuals[0]] ? tmpVisuals[0] : 0;
    for (let dy = 1; dy < 15; dy++) {
      const yOff = dy << 8;
      for (let dz = 1; dz < 15; dz++) {
        const zOff = yOff | (dz << 4);
        for (let dx = 1; dx < 15; dx++) {
          const idx = zOff | dx;
          const v = tmpVisuals[idx];
          if (v === fillVisual || !isOpaque[v]) continue;
          if (
            isOpaque[tmpVisuals[idx - 1]] &&
            isOpaque[tmpVisuals[idx + 1]] &&
            isOpaque[tmpVisuals[idx - 16]] &&
            isOpaque[tmpVisuals[idx + 16]] &&
            isOpaque[tmpVisuals[idx - 256]] &&
            isOpaque[tmpVisuals[idx + 256]]
          ) {
            if (fillVisual === 0) fillVisual = v;
            tmpVisuals[idx] = fillVisual;
          }
        }
      }
    }

    // 建立局部调色板（直接索引查表，零 Map 分配）
    const localPalette: number[] = [];
    for (let k = 0; k < 4096; k++) {
      const v = tmpVisuals[k];
      if (v >= tmpV2L.length) ensureV2LCapacity(v);
      let li = tmpV2L[v];
      if (li < 0) {
        li = localPalette.length;
        localPalette.push(v);
        tmpV2L[v] = li;
      }
      tmpLocalIdx[k] = li;
    }
    for (let p = 0; p < localPalette.length; p++) {
      tmpV2L[localPalette[p]] = -1;
    }

    const paletteLen = localPalette.length;
    const bits = bitsForPalette(paletteLen);
    const dataBytes = bits === 0 ? 0 : (4096 * bits) >> 3;
    const secBuf = Buffer.allocUnsafe(5 + paletteLen * 2 + dataBytes);

    secBuf.writeInt16LE(sy, 0);
    secBuf.writeUInt16LE(paletteLen, 2);
    secBuf[4] = bits;

    let off = 5;
    for (let p = 0; p < paletteLen; p++) {
      secBuf.writeUInt16LE(localPalette[p], off);
      off += 2;
    }

    if (bits === 1) {
      for (let k = 0; k < 4096; k += 8) {
        secBuf[off++] =
          tmpLocalIdx[k] |
          (tmpLocalIdx[k + 1] << 1) |
          (tmpLocalIdx[k + 2] << 2) |
          (tmpLocalIdx[k + 3] << 3) |
          (tmpLocalIdx[k + 4] << 4) |
          (tmpLocalIdx[k + 5] << 5) |
          (tmpLocalIdx[k + 6] << 6) |
          (tmpLocalIdx[k + 7] << 7);
      }
    } else if (bits === 2) {
      for (let k = 0; k < 4096; k += 4) {
        secBuf[off++] =
          tmpLocalIdx[k] |
          (tmpLocalIdx[k + 1] << 2) |
          (tmpLocalIdx[k + 2] << 4) |
          (tmpLocalIdx[k + 3] << 6);
      }
    } else if (bits === 4) {
      for (let k = 0; k < 4096; k += 2) {
        secBuf[off++] = tmpLocalIdx[k] | (tmpLocalIdx[k + 1] << 4);
      }
    } else if (bits === 8) {
      for (let k = 0; k < 4096; k++) {
        secBuf[off++] = tmpLocalIdx[k];
      }
    } else if (bits === 16) {
      for (let k = 0; k < 4096; k++) {
        secBuf.writeUInt16LE(tmpLocalIdx[k], off);
        off += 2;
      }
    }

    encodedSections.push(secBuf);
  }

  const header = Buffer.allocUnsafe(12);
  header.writeInt32LE(cx, 0);
  header.writeInt32LE(cz, 4);
  header.writeInt16LE(minY, 8);
  header.writeUInt16LE(encodedSections.length, 10);

  return nativeDeflate?.(header, encodedSections)
    ?? zlib.deflateRawSync(Buffer.concat([header, ...encodedSections]), { level: 6 });
}
