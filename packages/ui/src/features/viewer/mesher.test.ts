import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import { inflateRaw } from "./inflate";
import { decodeChunkPacket, decodePalette, SHAPE_CUBE, SHAPE_LIQUID, VoxelWorldStore } from "./mesher";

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
});
