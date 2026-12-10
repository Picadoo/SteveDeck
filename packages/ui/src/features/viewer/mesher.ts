import { inflateRaw } from "./inflate";

/**
 * 极简 3D 区块解包与网格构建器（零 Three.js、零 minecraft-data）：
 *  - 解压服务端发来的 deflateRaw 二进制区块
 *  - 维护轻量区块体素缓存（cx,cz -> Map<sy, Uint16Array(4096)>）
 *  - 按 16x16x16 section 生成交错顶点缓冲（pos3 + uv2 + color3 = 8 floats/vertex）
 *  - 支持 6 向面剔除（含跨 chunk/section 边界）、方向假光照、4 角简易 AO、半透明分层、交叉植物与半砖/薄层
 */

export const ATLAS_GRID = 32;
const TILE_STEP = 1 / ATLAS_GRID;
// 极小 UV 内缩（避免低端 GPU 浮点误差采样到相邻格子像素）
const UV_PAD = 0.0004;

// 与服务端 blockVisuals.ts 严格对齐
export const SHAPE_AIR = 0;
export const SHAPE_CUBE = 1;
export const SHAPE_TRANSLUCENT = 2;
export const SHAPE_CUTOUT = 3;
export const SHAPE_LIQUID = 4;
export const SHAPE_CROSS = 5;
export const SHAPE_SLAB = 6;
export const SHAPE_FLAT = 7;

export interface PaletteEntry {
  top: number;
  side: number;
  bottom: number;
  shape: number;
  tintMask: number;
  r: number;
  g: number;
  b: number;
}

export interface DecodedChunk {
  cx: number;
  cz: number;
  minY: number;
  sections: Map<number, Uint16Array>;
}

export interface MeshBatch {
  verts: Float32Array;
  indices: Uint16Array;
}

export interface SectionMeshBuffers {
  opaqueVerts: Float32Array;
  opaqueIndices: Uint16Array;
  transVerts: Float32Array;
  transIndices: Uint16Array;
  extraOpaqueBatches?: MeshBatch[];
  extraTransBatches?: MeshBatch[];
}

export interface VoxelHit {
  x: number;
  y: number;
  z: number;
  nx: number;
  ny: number;
  nz: number;
  shape: number;
  t: number;
}

export function decodePalette(bytes: Uint8Array): PaletteEntry[] {
  const ENTRY = 12;
  const count = Math.floor(bytes.byteLength / ENTRY);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: PaletteEntry[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const off = i * ENTRY;
    out[i] = {
      top: dv.getUint16(off, true),
      side: dv.getUint16(off + 2, true),
      bottom: dv.getUint16(off + 4, true),
      shape: bytes[off + 6],
      tintMask: bytes[off + 7],
      r: bytes[off + 8] / 255,
      g: bytes[off + 9] / 255,
      b: bytes[off + 10] / 255,
    };
  }
  return out;
}

export function decodeChunkPacket(compressed: Uint8Array): DecodedChunk {
  const raw = inflateRaw(compressed);
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const cx = dv.getInt32(0, true);
  const cz = dv.getInt32(4, true);
  const minY = dv.getInt16(8, true);
  const sectionCount = dv.getUint16(10, true);

  const sections = new Map<number, Uint16Array>();
  let off = 12;

  for (let s = 0; s < sectionCount; s++) {
    const sy = dv.getInt16(off, true);
    const paletteLen = dv.getUint16(off + 2, true);
    const bits = raw[off + 4];
    off += 5;

    const localPal = new Uint16Array(paletteLen);
    for (let p = 0; p < paletteLen; p++) {
      localPal[p] = dv.getUint16(off, true);
      off += 2;
    }

    const blocks = new Uint16Array(4096);
    if (bits === 0) {
      blocks.fill(localPal[0] || 0);
    } else if (bits === 1) {
      for (let k = 0; k < 4096; k += 8) {
        const b = raw[off++];
        blocks[k] = localPal[b & 1];
        blocks[k + 1] = localPal[(b >> 1) & 1];
        blocks[k + 2] = localPal[(b >> 2) & 1];
        blocks[k + 3] = localPal[(b >> 3) & 1];
        blocks[k + 4] = localPal[(b >> 4) & 1];
        blocks[k + 5] = localPal[(b >> 5) & 1];
        blocks[k + 6] = localPal[(b >> 6) & 1];
        blocks[k + 7] = localPal[(b >> 7) & 1];
      }
    } else if (bits === 2) {
      for (let k = 0; k < 4096; k += 4) {
        const b = raw[off++];
        blocks[k] = localPal[b & 3];
        blocks[k + 1] = localPal[(b >> 2) & 3];
        blocks[k + 2] = localPal[(b >> 4) & 3];
        blocks[k + 3] = localPal[(b >> 6) & 3];
      }
    } else if (bits === 4) {
      for (let k = 0; k < 4096; k += 2) {
        const b = raw[off++];
        blocks[k] = localPal[b & 15];
        blocks[k + 1] = localPal[(b >> 4) & 15];
      }
    } else if (bits === 8) {
      for (let k = 0; k < 4096; k++) {
        blocks[k] = localPal[raw[off++]];
      }
    } else if (bits === 16) {
      for (let k = 0; k < 4096; k++) {
        blocks[k] = localPal[dv.getUint16(off, true)];
        off += 2;
      }
    }
    sections.set(sy, blocks);
  }

  return { cx, cz, minY, sections };
}

// 6 个标准方块面定义（CCW 外法向）
// 每个面：dir[3], shade, faceKind(0=top,1=side,2=bottom), 4 corners [x, y, z, u, v, aoS1x, aoS1y, aoS1z, aoS2x, aoS2y, aoS2z]
interface FaceDef {
  dir: [number, number, number];
  shade: number;
  slot: 0 | 1 | 2;
  corners: ReadonlyArray<readonly [number, number, number, number, number]>;
}

const FACES: readonly FaceDef[] = [
  // +Y (top)
  {
    dir: [0, 1, 0],
    shade: 1.0,
    slot: 0,
    corners: [
      [0, 1, 1, 0, 1],
      [1, 1, 1, 1, 1],
      [1, 1, 0, 1, 0],
      [0, 1, 0, 0, 0],
    ],
  },
  // -Y (bottom)
  {
    dir: [0, -1, 0],
    shade: 0.52,
    slot: 2,
    corners: [
      [0, 0, 0, 0, 0],
      [1, 0, 0, 1, 0],
      [1, 0, 1, 1, 1],
      [0, 0, 1, 0, 1],
    ],
  },
  // +Z (south)
  {
    dir: [0, 0, 1],
    shade: 0.82,
    slot: 1,
    corners: [
      [0, 0, 1, 0, 1],
      [1, 0, 1, 1, 1],
      [1, 1, 1, 1, 0],
      [0, 1, 1, 0, 0],
    ],
  },
  // -Z (north)
  {
    dir: [0, 0, -1],
    shade: 0.82,
    slot: 1,
    corners: [
      [1, 0, 0, 0, 1],
      [0, 0, 0, 1, 1],
      [0, 1, 0, 1, 0],
      [1, 1, 0, 0, 0],
    ],
  },
  // +X (east)
  {
    dir: [1, 0, 0],
    shade: 0.68,
    slot: 1,
    corners: [
      [1, 0, 1, 0, 1],
      [1, 0, 0, 1, 1],
      [1, 1, 0, 1, 0],
      [1, 1, 1, 0, 0],
    ],
  },
  // -X (west)
  {
    dir: [-1, 0, 0],
    shade: 0.68,
    slot: 1,
    corners: [
      [0, 0, 0, 0, 1],
      [0, 0, 1, 1, 1],
      [0, 1, 1, 1, 0],
      [0, 1, 0, 0, 0],
    ],
  },
];

const AO_CURVE = [0.58, 0.74, 0.88, 1.0];

// WebGL1 Uint16 索引安全上限（65532 顶点 = 16383 个四边形）
const MAX_VERTS_PER_PASS = 64000;

export class VoxelWorldStore {
  private chunks = new Map<string, Map<number, Uint16Array>>();
  // 18x18x18 带边界填充区（中心 16x16x16 + 6 面/12 棱/8 角 1 格邻域），避免构建网格时上万次字符串拼接与 Map 查找
  private padBuf = new Uint16Array(18 * 18 * 18);
  palette: PaletteEntry[] = [];

  clear(): void {
    this.chunks.clear();
  }

  setPalette(pal: PaletteEntry[]): void {
    this.palette = pal;
  }

  setChunk(chunk: DecodedChunk): void {
    this.chunks.set(`${chunk.cx},${chunk.cz}`, chunk.sections);
  }

  removeChunk(cx: number, cz: number): void {
    this.chunks.delete(`${cx},${cz}`);
  }

  getChunkSections(cx: number, cz: number): Map<number, Uint16Array> | undefined {
    return this.chunks.get(`${cx},${cz}`);
  }

  setBlock(wx: number, wy: number, wz: number, vid: number): boolean {
    const cx = wx >> 4;
    const cz = wz >> 4;
    const sections = this.chunks.get(`${cx},${cz}`);
    if (!sections) return false;
    const sy = wy & ~15;
    let sec = sections.get(sy);
    if (!sec) {
      if (vid === 0) return false;
      sec = new Uint16Array(4096);
      sections.set(sy, sec);
    }
    const idx = ((wy & 15) << 8) | ((wz & 15) << 4) | (wx & 15);
    if (sec[idx] === vid) return false;
    sec[idx] = vid;
    return true;
  }

  getVisual(wx: number, wy: number, wz: number): number {
    const cx = wx >> 4;
    const cz = wz >> 4;
    const sections = this.chunks.get(`${cx},${cz}`);
    if (!sections) return 0;
    const sec = sections.get(wy & ~15);
    if (!sec) return 0;
    return sec[((wy & 15) << 8) | ((wz & 15) << 4) | (wx & 15)];
  }

  /**
   * Amanatides-Woo 3D 格点 DDA 射线检测（跳过空气与液体，精准命中固体/箱子/按钮/半砖/植物方块）。
   */
  raycast(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, maxDist = 24): VoxelHit | null {
    const len = Math.hypot(dx, dy, dz);
    if (!len || !Number.isFinite(len)) return null;
    dx /= len;
    dy /= len;
    dz /= len;

    let x = Math.floor(ox);
    let y = Math.floor(oy);
    let z = Math.floor(oz);

    const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
    const stepY = dy > 0 ? 1 : dy < 0 ? -1 : 0;
    const stepZ = dz > 0 ? 1 : dz < 0 ? -1 : 0;

    const tDeltaX = stepX !== 0 ? Math.abs(1 / dx) : 1e30;
    const tDeltaY = stepY !== 0 ? Math.abs(1 / dy) : 1e30;
    const tDeltaZ = stepZ !== 0 ? Math.abs(1 / dz) : 1e30;

    const frac = (v: number) => v - Math.floor(v);
    let tMaxX = stepX > 0 ? (1 - frac(ox)) * tDeltaX : stepX < 0 ? frac(ox) * tDeltaX : 1e30;
    let tMaxY = stepY > 0 ? (1 - frac(oy)) * tDeltaY : stepY < 0 ? frac(oy) * tDeltaY : 1e30;
    let tMaxZ = stepZ > 0 ? (1 - frac(oz)) * tDeltaZ : stepZ < 0 ? frac(oz) * tDeltaZ : 1e30;

    let t = 0;
    let nx = 0;
    let ny = 0;
    let nz = 0;

    for (let step = 0; step < 256; step++) {
      if (t > maxDist) break;
      if (step > 0) {
        const vid = this.getVisual(x, y, z);
        if (vid !== 0) {
          const p = this.palette[vid];
          const shape = p?.shape ?? SHAPE_AIR;
          if (shape !== SHAPE_AIR && shape !== SHAPE_LIQUID) {
            return { x, y, z, nx, ny, nz, shape, t };
          }
        }
      }

      if (tMaxX <= tMaxY && tMaxX <= tMaxZ) {
        t = tMaxX;
        tMaxX += tDeltaX;
        x += stepX;
        nx = -stepX;
        ny = 0;
        nz = 0;
      } else if (tMaxY <= tMaxZ) {
        t = tMaxY;
        tMaxY += tDeltaY;
        y += stepY;
        nx = 0;
        ny = -stepY;
        nz = 0;
      } else {
        t = tMaxZ;
        tMaxZ += tDeltaZ;
        z += stepZ;
        nx = 0;
        ny = 0;
        nz = -stepZ;
      }
    }
    return null;
  }

  /**
   * 为单个 16x16x16 section 构建不透明与半透明两路 WebGL1 缓冲。
   */
  buildSectionMesh(cx: number, sy: number, cz: number, flatColorMode = false): SectionMeshBuffers | null {
    const sections = this.chunks.get(`${cx},${cz}`);
    const sec = sections?.get(sy);
    if (!sec) return null;

    const pal = this.palette;
    const pad = this.padBuf;
    pad.fill(0);

    // 1. 中心 16x16x16（批量行拷贝）
    for (let dy = 0; dy < 16; dy++) {
      const syOff = dy << 8;
      const pyOff = (dy + 1) * 324;
      for (let dz = 0; dz < 16; dz++) {
        const sRow = syOff | (dz << 4);
        const pRow = pyOff + (dz + 1) * 18 + 1;
        pad.set(sec.subarray(sRow, sRow + 16), pRow);
      }
    }

    // 2. 一次性拷贝周围 26 个相邻区域贴边 1 格体素（最多 9 次 chunk Map + 26 次 section Map 查找）
    for (let ox = -1; ox <= 1; ox++) {
      const col = ox === 0 ? sections : this.chunks.get(`${cx + ox},${cz}`);
      const pxStart = ox === -1 ? 0 : ox === 0 ? 1 : 17;
      const lxStart = ox === -1 ? 15 : 0;
      const xCount = ox === 0 ? 16 : 1;

      for (let oz = -1; oz <= 1; oz++) {
        const cMap = ox === 0 && oz === 0 ? sections : oz === 0 ? col : this.chunks.get(`${cx + ox},${cz + oz}`);
        if (!cMap) continue;
        const pzStart = oz === -1 ? 0 : oz === 0 ? 1 : 17;
        const lzStart = oz === -1 ? 15 : 0;
        const zCount = oz === 0 ? 16 : 1;

        for (let oy = -1; oy <= 1; oy++) {
          if (ox === 0 && oy === 0 && oz === 0) continue;
          const nsec = cMap.get(sy + (oy << 4));
          if (!nsec) continue;
          const pyStart = oy === -1 ? 0 : oy === 0 ? 1 : 17;
          const lyStart = oy === -1 ? 15 : 0;
          const yCount = oy === 0 ? 16 : 1;

          for (let dy = 0; dy < yCount; dy++) {
            const pBaseY = (pyStart + dy) * 324;
            const sBaseY = (lyStart + dy) << 8;
            for (let dz = 0; dz < zCount; dz++) {
              const pBase = pBaseY + (pzStart + dz) * 18 + pxStart;
              const sBase = sBaseY | ((lzStart + dz) << 4) | lxStart;
              if (xCount === 16) {
                pad.set(nsec.subarray(sBase, sBase + 16), pBase);
              } else {
                pad[pBase] = nsec[sBase];
              }
            }
          }
        }
      }
    }

    let oVerts: number[] = [];
    let oIdx: number[] = [];
    let tVerts: number[] = [];
    let tIdx: number[] = [];
    const oExtra: MeshBatch[] = [];
    const tExtra: MeshBatch[] = [];

    const flushOpaqueBatch = () => {
      if (oIdx.length > 0) {
        oExtra.push({ verts: new Float32Array(oVerts), indices: new Uint16Array(oIdx) });
      }
      oVerts = [];
      oIdx = [];
    };
    const flushTransBatch = () => {
      if (tIdx.length > 0) {
        tExtra.push({ verts: new Float32Array(tVerts), indices: new Uint16Array(tIdx) });
      }
      tVerts = [];
      tIdx = [];
    };

    const wx0 = cx << 4;
    const wz0 = cz << 4;

    const isSolidAt = (padIdx: number): number => {
      const v = pad[padIdx];
      if (v === 0) return 0;
      const p = pal[v];
      return p && p.shape === SHAPE_CUBE ? 1 : 0;
    };

    const pushOpaqueQuad = (
      x0: number,
      y0: number,
      z0: number,
      x1: number,
      y1: number,
      z1: number,
      x2: number,
      y2: number,
      z2: number,
      x3: number,
      y3: number,
      z3: number,
      tileIdx: number,
      r: number,
      g: number,
      b: number,
      ao0: number,
      ao1: number,
      ao2: number,
      ao3: number,
      vScale = 1,
    ) => {
      if ((oVerts.length >> 3) + 4 > MAX_VERTS_PER_PASS) flushOpaqueBatch();
      const baseV = oVerts.length >> 3;

      const u0 = flatColorMode ? UV_PAD : (tileIdx & 31) * TILE_STEP + UV_PAD;
      const v0 = flatColorMode ? UV_PAD : (tileIdx >> 5) * TILE_STEP + UV_PAD;
      const u1 = u0 + TILE_STEP - UV_PAD * 2;
      const v1 = v0 + (TILE_STEP - UV_PAD * 2) * vScale;

      oVerts.push(
        x0, y0, z0, u0, v1, r * ao0, g * ao0, b * ao0,
        x1, y1, z1, u1, v1, r * ao1, g * ao1, b * ao1,
        x2, y2, z2, u1, v0, r * ao2, g * ao2, b * ao2,
        x3, y3, z3, u0, v0, r * ao3, g * ao3, b * ao3,
      );

      if (ao0 + ao2 >= ao1 + ao3) {
        oIdx.push(baseV, baseV + 1, baseV + 2, baseV, baseV + 2, baseV + 3);
      } else {
        oIdx.push(baseV + 1, baseV + 2, baseV + 3, baseV + 1, baseV + 3, baseV);
      }
    };

    for (let dy = 0; dy < 16; dy++) {
      const wy = sy + dy;
      const yOff = dy << 8;
      const pyOff = (dy + 1) * 324;
      for (let dz = 0; dz < 16; dz++) {
        const wz = wz0 + dz;
        const zOff = yOff | (dz << 4);
        const pzOff = pyOff + (dz + 1) * 18;
        for (let dx = 0; dx < 16; dx++) {
          const vid = sec[zOff | dx];
          if (vid === 0) continue;
          const p = pal[vid];
          if (!p || p.shape === SHAPE_AIR) continue;

          const wx = wx0 + dx;
          const shape = p.shape;
          const centerPad = pzOff + dx + 1;

          // ===== 十字交叉植物 / 火把 / 农作物 =====
          if (shape === SHAPE_CROSS) {
            const tr = p.tintMask ? p.r : 1;
            const tg = p.tintMask ? p.g : 1;
            const tb = p.tintMask ? p.b : 1;
            const tile = p.side;
            // 对角面 A（双面）
            pushOpaqueQuad(
              wx + 0.15, wy, wz + 0.15,
              wx + 0.85, wy, wz + 0.85,
              wx + 0.85, wy + 0.92, wz + 0.85,
              wx + 0.15, wy + 0.92, wz + 0.15,
              tile, tr * 0.9, tg * 0.9, tb * 0.9, 1, 1, 1, 1,
            );
            pushOpaqueQuad(
              wx + 0.85, wy, wz + 0.85,
              wx + 0.15, wy, wz + 0.15,
              wx + 0.15, wy + 0.92, wz + 0.15,
              wx + 0.85, wy + 0.92, wz + 0.85,
              tile, tr * 0.9, tg * 0.9, tb * 0.9, 1, 1, 1, 1,
            );
            // 对角面 B（双面）
            pushOpaqueQuad(
              wx + 0.85, wy, wz + 0.15,
              wx + 0.15, wy, wz + 0.85,
              wx + 0.15, wy + 0.92, wz + 0.85,
              wx + 0.85, wy + 0.92, wz + 0.15,
              tile, tr * 0.85, tg * 0.85, tb * 0.85, 1, 1, 1, 1,
            );
            pushOpaqueQuad(
              wx + 0.15, wy, wz + 0.85,
              wx + 0.85, wy, wz + 0.15,
              wx + 0.85, wy + 0.92, wz + 0.15,
              wx + 0.15, wy + 0.92, wz + 0.85,
              tile, tr * 0.85, tg * 0.85, tb * 0.85, 1, 1, 1, 1,
            );
            continue;
          }

          const isTransPass = shape === SHAPE_TRANSLUCENT || shape === SHAPE_LIQUID;
          const height =
            shape === SHAPE_FLAT ? 0.12 : shape === SHAPE_SLAB ? 0.5 : shape === SHAPE_LIQUID ? 0.88 : 1.0;
          const doAo = shape === SHAPE_CUBE;

          for (let f = 0; f < 6; f++) {
            const face = FACES[f];
            const [nx, ny, nz] = face.dir;
            const nPadBase = centerPad + ny * 324 + nz * 18 + nx;
            const nVid = pad[nPadBase];

            // 面剔除规则
            if (nVid !== 0) {
              const np = pal[nVid];
              if (np) {
                if (shape === SHAPE_CUBE) {
                  if (np.shape === SHAPE_CUBE) continue;
                } else if (shape === SHAPE_LIQUID || shape === SHAPE_TRANSLUCENT) {
                  if (nVid === vid || np.shape === SHAPE_CUBE) continue;
                } else if (shape === SHAPE_CUTOUT) {
                  if (np.shape === SHAPE_CUBE) continue;
                } else if (shape === SHAPE_SLAB || shape === SHAPE_FLAT) {
                  if (ny === -1 && np.shape === SHAPE_CUBE) continue;
                }
              }
            }

            const tileIdx = face.slot === 0 ? p.top : face.slot === 2 ? p.bottom : p.side;
            const applyTint =
              (face.slot === 0 && (p.tintMask & 1)) ||
              (face.slot === 1 && (p.tintMask & 2)) ||
              (face.slot === 2 && (p.tintMask & 4));
            const r = (applyTint ? p.r : 1) * face.shade;
            const g = (applyTint ? p.g : 1) * face.shade;
            const b = (applyTint ? p.b : 1) * face.shade;

            const c = face.corners;
            let ao0 = 1;
            let ao1 = 1;
            let ao2 = 1;
            let ao3 = 1;

            if (doAo) {
              const calcAo = (cxCorner: number, cyCorner: number, czCorner: number): number => {
                const ox = cxCorner === 1 ? 1 : -1;
                const oy = cyCorner === 1 ? 1 : -1;
                const oz = czCorner === 1 ? 1 : -1;
                let s1 = 0;
                let s2 = 0;
                let cr = 0;
                if (ny !== 0) {
                  s1 = isSolidAt(nPadBase + ox);
                  s2 = isSolidAt(nPadBase + oz * 18);
                  cr = s1 && s2 ? 1 : isSolidAt(nPadBase + oz * 18 + ox);
                } else if (nx !== 0) {
                  s1 = isSolidAt(nPadBase + oy * 324);
                  s2 = isSolidAt(nPadBase + oz * 18);
                  cr = s1 && s2 ? 1 : isSolidAt(nPadBase + oy * 324 + oz * 18);
                } else {
                  s1 = isSolidAt(nPadBase + ox);
                  s2 = isSolidAt(nPadBase + oy * 324);
                  cr = s1 && s2 ? 1 : isSolidAt(nPadBase + oy * 324 + ox);
                }
                return AO_CURVE[3 - (s1 + s2 + cr)];
              };
              ao0 = calcAo(c[0][0], c[0][1], c[0][2]);
              ao1 = calcAo(c[1][0], c[1][1], c[1][2]);
              ao2 = calcAo(c[2][0], c[2][1], c[2][2]);
              ao3 = calcAo(c[3][0], c[3][1], c[3][2]);
            }

            const y0 = wy + c[0][1] * height;
            const y1 = wy + c[1][1] * height;
            const y2 = wy + c[2][1] * height;
            const y3 = wy + c[3][1] * height;

            // 单批顶点数达到 16 位索引安全上限前分拆新批（P2-32：高密度树叶/非完整方块不丢面不回绕）
            if (isTransPass) {
              if ((tVerts.length >> 3) + 4 > MAX_VERTS_PER_PASS) flushTransBatch();
            } else {
              if ((oVerts.length >> 3) + 4 > MAX_VERTS_PER_PASS) flushOpaqueBatch();
            }
            const verts = isTransPass ? tVerts : oVerts;
            const indices = isTransPass ? tIdx : oIdx;
            const baseV = verts.length >> 3;

            const uBase = flatColorMode ? UV_PAD : (tileIdx & 31) * TILE_STEP + UV_PAD;
            const vBase = flatColorMode ? UV_PAD : (tileIdx >> 5) * TILE_STEP + UV_PAD;
            const uSpan = TILE_STEP - UV_PAD * 2;
            const vSpan = (TILE_STEP - UV_PAD * 2) * (face.slot === 1 ? height : 1);

            verts.push(
              wx + c[0][0], y0, wz + c[0][2], uBase + c[0][3] * uSpan, vBase + c[0][4] * vSpan, r * ao0, g * ao0, b * ao0,
              wx + c[1][0], y1, wz + c[1][2], uBase + c[1][3] * uSpan, vBase + c[1][4] * vSpan, r * ao1, g * ao1, b * ao1,
              wx + c[2][0], y2, wz + c[2][2], uBase + c[2][3] * uSpan, vBase + c[2][4] * vSpan, r * ao2, g * ao2, b * ao2,
              wx + c[3][0], y3, wz + c[3][2], uBase + c[3][3] * uSpan, vBase + c[3][4] * vSpan, r * ao3, g * ao3, b * ao3,
            );

            if (ao0 + ao2 >= ao1 + ao3) {
              indices.push(baseV, baseV + 1, baseV + 2, baseV, baseV + 2, baseV + 3);
            } else {
              indices.push(baseV + 1, baseV + 2, baseV + 3, baseV + 1, baseV + 3, baseV);
            }
          }
        }
      }
    }

    if (oIdx.length === 0 && oExtra.length === 0 && tIdx.length === 0 && tExtra.length === 0) return null;
    const allOpaque: MeshBatch[] = oIdx.length > 0
      ? [...oExtra, { verts: new Float32Array(oVerts), indices: new Uint16Array(oIdx) }]
      : oExtra;
    const allTrans: MeshBatch[] = tIdx.length > 0
      ? [...tExtra, { verts: new Float32Array(tVerts), indices: new Uint16Array(tIdx) }]
      : tExtra;
    const primaryOpaque = allOpaque[0] ?? { verts: new Float32Array(0), indices: new Uint16Array(0) };
    const primaryTrans = allTrans[0] ?? { verts: new Float32Array(0), indices: new Uint16Array(0) };
    return {
      opaqueVerts: primaryOpaque.verts,
      opaqueIndices: primaryOpaque.indices,
      transVerts: primaryTrans.verts,
      transIndices: primaryTrans.indices,
      ...(allOpaque.length > 1 ? { extraOpaqueBatches: allOpaque.slice(1) } : {}),
      ...(allTrans.length > 1 ? { extraTransBatches: allTrans.slice(1) } : {}),
    };
  }
}
