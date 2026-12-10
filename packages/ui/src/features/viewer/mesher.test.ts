import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import { inflateRaw } from "./inflate";
import {
  decodeChunkPacket,
  decodePalette,
  SHAPE_CUBE,
  SHAPE_CUTOUT,
  SHAPE_LIQUID,
  VoxelWorldStore,
} from "./mesher";

describe("viewer inflateRaw", () => {
  it("准确解压 stored / fixed / dynamic deflateRaw 数据", () => {
    const cases = [
      Buffer.from(""),
      Buffer.from("hello stevedeck viewer!"),
      Buffer.from("AABBCCDD".repeat(500)),
      Buffer.from(Array.from({ length: 8192 }, (_, i) => (i * 37 + (i >> 4)) & 255)),
    ];
    for (const orig of cases) {
      for (const level of [0, 1, 6, 9]) {
        const comp = zlib.deflateRawSync(orig, { level });
        const dec = inflateRaw(new Uint8Array(comp));
        expect(Buffer.from(dec).equals(orig)).toBe(true);
      }
    }
  });
});

describe("viewer mesher", () => {
  function makePalette() {
    // 0: air, 1: opaque cube
    const buf = new Uint8Array(24);
    const dv = new DataView(buf.buffer);
    dv.setUint16(12, 10, true);
    dv.setUint16(14, 10, true);
    dv.setUint16(16, 10, true);
    buf[18] = SHAPE_CUBE;
    buf[19] = 0;
    buf[20] = 255;
    buf[21] = 255;
    buf[22] = 255;
    return decodePalette(buf);
  }

  function encodeChunkWithBlocks(cx: number, cz: number, sy: number, coords: Array<[number, number, number]>) {
    const header = Buffer.alloc(12);
    header.writeInt32LE(cx, 0);
    header.writeInt32LE(cz, 4);
    header.writeInt16LE(0, 8);
    header.writeUInt16LE(1, 10);

    // 2 entries palette: [0, 1], bits=1 => 512 bytes
    const sec = Buffer.alloc(5 + 4 + 512);
    sec.writeInt16LE(sy, 0);
    sec.writeUInt16LE(2, 2);
    sec[4] = 1;
    sec.writeUInt16LE(0, 5);
    sec.writeUInt16LE(1, 7);
    const dataOff = 9;
    for (const [x, y, z] of coords) {
      const k = (y << 8) | (z << 4) | x;
      sec[dataOff + (k >> 3)] |= 1 << (k & 7);
    }
    return new Uint8Array(zlib.deflateRawSync(Buffer.concat([header, sec])));
  }

  it("单个实心方块生成 6 面（24 顶点 / 36 索引），相邻两方块自动剔除贴合面（10 面 / 60 索引）", () => {
    const store = new VoxelWorldStore();
    store.setPalette(makePalette());

    const one = decodeChunkPacket(encodeChunkWithBlocks(0, 0, 0, [[5, 5, 5]]));
    store.setChunk(one);
    const m1 = store.buildSectionMesh(0, 0, 0);
    expect(m1).not.toBeNull();
    expect(m1!.opaqueIndices.length).toBe(36);
    expect(m1!.opaqueVerts.length).toBe(24 * 8);

    // 紧邻加一个方块 (6,5,5) → 共用 2 个面被剔除，剩 10 面 = 60 索引
    expect(store.setBlock(6, 5, 5, 1)).toBe(true);
    const m2 = store.buildSectionMesh(0, 0, 0);
    expect(m2!.opaqueIndices.length).toBe(60);
    expect(m2!.opaqueVerts.length).toBe(40 * 8);
  });

  it("DDA 体素射线检测：穿透空气与液体并精准返回命中方块坐标与法线，超距返回 null", () => {
    const store = new VoxelWorldStore();
    // 0: air, 1: cube, 2: water(liquid)
    const palBuf = new Uint8Array(36);
    const dv = new DataView(palBuf.buffer);
    dv.setUint16(12, 10, true);
    palBuf[18] = SHAPE_CUBE;
    dv.setUint16(24, 11, true);
    palBuf[30] = SHAPE_LIQUID;
    store.setPalette(decodePalette(palBuf));

    const chunk = decodeChunkPacket(encodeChunkWithBlocks(0, 0, 0, [[6, 5, 5]]));
    store.setChunk(chunk);
    // 在 (4,5,5) 放液体（水）：射线应穿透它命中后面的 (6,5,5)
    expect(store.setBlock(4, 5, 5, 2)).toBe(true);

    const hit = store.raycast(1.5, 5.5, 5.5, 1, 0, 0, 12);
    expect(hit).not.toBeNull();
    expect(hit!.x).toBe(6);
    expect(hit!.y).toBe(5);
    expect(hit!.z).toBe(5);
    expect(hit!.nx).toBe(-1);
    expect(hit!.ny).toBe(0);
    expect(hit!.nz).toBe(0);

    // 超出最大探测距离则返回 null
    expect(store.raycast(1.5, 5.5, 5.5, 1, 0, 0, 3)).toBeNull();
  });

  it("跨区块水平边界与跨 section 垂直边界的相邻实心面应被正确剔除", () => {
    const store = new VoxelWorldStore();
    store.setPalette(makePalette());

    // chunk (0,0) 在 (15, 15, 5) 放实心方块；chunk (1,0) 在 (0, 15, 5) 紧邻放一个（跨 X 区块边界）；
    // 同柱 chunk (0,0) 在 (15, 16, 5)（sy=16 section 的 y=0）紧邻再放一个（跨 Y section 边界）
    const c00 = decodeChunkPacket(encodeChunkWithBlocks(0, 0, 0, [[15, 15, 5]]));
    const c10 = decodeChunkPacket(encodeChunkWithBlocks(1, 0, 0, [[0, 15, 5]]));
    const c00Top = decodeChunkPacket(encodeChunkWithBlocks(0, 0, 16, [[15, 0, 5]]));
    c00.sections.set(16, c00Top.sections.get(16)!);
    store.setChunk(c00);
    store.setChunk(c10);

    // c00 sy=0 的 (15,15,5) 与 +X (c10 的 0,15,5) 以及 +Y (sy=16 的 15,0,5) 相邻 → 剔除 2 个面，剩 4 面 = 24 索引
    const m00 = store.buildSectionMesh(0, 0, 0);
    expect(m00!.opaqueIndices.length).toBe(24);
    // c10 sy=0 的 (0,15,5) 与 -X 相邻 → 剔除 1 个面，剩 5 面 = 30 索引
    const m10 = store.buildSectionMesh(1, 0, 0);
    expect(m10!.opaqueIndices.length).toBe(30);
    // c00 sy=16 的 (15,0,5) 与 -Y 相邻 → 剔除 1 个面，剩 5 面 = 30 索引
    const m00Top = store.buildSectionMesh(0, 16, 0);
    expect(m00Top!.opaqueIndices.length).toBe(30);
  });

  it("高密度 Cutout section 超过 16 位顶点上限时分批输出而不丢面或溢出 Uint16（P2-32）", () => {
    const store = new VoxelWorldStore();
    const buf = new Uint8Array(24);
    const dv = new DataView(buf.buffer);
    dv.setUint16(12, 10, true);
    dv.setUint16(14, 10, true);
    dv.setUint16(16, 10, true);
    buf[18] = SHAPE_CUTOUT;
    buf[20] = 255;
    buf[21] = 255;
    buf[22] = 255;
    store.setPalette(decodePalette(buf));

    // 16x16x16 全填树叶（SHAPE_CUTOUT）：相邻互不剔除，共 4096 * 6 * 4 = 98304 顶点（超 65535）
    const dense = new Uint16Array(4096);
    dense.fill(1);
    store.setChunk({ cx: 0, cz: 0, minY: 0, sections: new Map([[0, dense]]) });

    const m = store.buildSectionMesh(0, 0, 0);
    expect(m).not.toBeNull();
    expect(m!.extraOpaqueBatches).toBeDefined();
    expect(m!.extraOpaqueBatches!.length).toBeGreaterThanOrEqual(1);

    const batches = [
      { verts: m!.opaqueVerts, indices: m!.opaqueIndices },
      ...m!.extraOpaqueBatches!,
    ];
    let totalIndices = 0;
    for (const b of batches) {
      const vertCount = b.verts.length / 8;
      expect(vertCount).toBeLessThanOrEqual(65535);
      for (let i = 0; i < b.indices.length; i++) {
        expect(b.indices[i]).toBeLessThan(vertCount);
      }
      totalIndices += b.indices.length;
    }
    // 4096 方块 * 6 面 * 6 索引 = 147456 索引（零丢面）
    expect(totalIndices).toBe(4096 * 6 * 6);
  });
});
