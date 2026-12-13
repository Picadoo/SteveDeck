/* 自研轻量 3D 视角服务端单测：全版本方块可视映射 + 二进制区块压缩/还原 + 体积门禁。
   需先 pnpm build（测编译产物 dist/）。 */
const test = require("node:test");
const assert = require("node:assert");
const zlib = require("zlib");
const { getVersionVisualMap, BlockShape } = require("../dist/viewer/blockVisuals.js");
const { packChunkColumn } = require("../dist/viewer/chunkPacker.js");

test("方块视觉映射按版本共享，超限淘汰冷版本且旧会话仍能读取原调色板", (context) => {
  const modules = require("node:module");
  const load = modules._load;
  context.mock.method(modules, "_load", function (key, ...args) {
    if (key === "minecraft-data") return () => ({ blocksArray: [{ id: 1, name: "stone" }] });
    return load.call(this, key, ...args);
  });
  const limit = process.env.MCBOT_LOW_MEMORY === "1" ? 4 : 12;
  const hot = getVersionVisualMap("fixture-hot");
  const old = getVersionVisualMap("fixture-cold");
  for (let index = 2; index < limit; index++) getVersionVisualMap(`fixture-${index}`);
  assert.strictEqual(getVersionVisualMap("fixture-hot"), hot);
  getVersionVisualMap("fixture-next");
  assert.strictEqual(getVersionVisualMap("fixture-hot"), hot);
  assert.notStrictEqual(getVersionVisualMap("fixture-cold"), old);
  assert.ok(old.stateToVisual[16] > 0);
});

test("getVersionVisualMap：1.8.8 ~ 1.21.4 全版本映射与调色板体积极简", () => {
  for (const ver of ["1.8.8", "1.12.2", "1.16.5", "1.20.1", "1.21.4"]) {
    const vm = getVersionVisualMap(ver);
    assert.ok(vm.paletteCount > 40 && vm.paletteCount < 600, `${ver} 调色板数量异常: ${vm.paletteCount}`);
    assert.ok(vm.paletteBytes.byteLength < 8192, `${ver} 调色板过大: ${vm.paletteBytes.byteLength}B`);
    assert.equal(vm.isOpaque[0], 0, "visualId=0 恒为空气");

    // 空气、石头、水、草方块均有合理映射
    const stoneId = vm.nameToVisual.get("stone");
    assert.ok(stoneId && stoneId > 0 && vm.isOpaque[stoneId] === 1, `${ver} stone 应为实心立方体`);
    const waterId = vm.nameToVisual.get("water");
    assert.ok(waterId && waterId > 0 && vm.isOpaque[waterId] === 0, `${ver} water 不应为不透明实心`);
    const grassId = vm.nameToVisual.get("grass_block") ?? vm.nameToVisual.get("grass");
    assert.ok(grassId && grassId > 0, `${ver} grass 应有映射`);
  }
});

test("packChunkColumn：1.20.1 模拟地形压缩后 < 1.5KB 且表面方块精确无损", () => {
  const vm = getVersionVisualMap("1.20.1");
  const mcData = require("minecraft-data")("1.20.1");
  const bedrock = mcData.blocksByName.bedrock.defaultState;
  const deepslate = mcData.blocksByName.deepslate.defaultState;
  const stone = mcData.blocksByName.stone.defaultState;
  const ironOre = mcData.blocksByName.iron_ore.defaultState;
  const dirt = mcData.blocksByName.dirt.defaultState;
  const grass = mcData.blocksByName.grass_block.defaultState;
  const water = mcData.blocksByName.water.defaultState;

  // 构造轻量模拟 column（与 prismarine-chunk 同接口）
  const minY = -64;
  const worldHeight = 384;
  const blocks = new Map();
  const sections = new Array(24).fill(null);
  const set = (x, y, z, sid) => {
    blocks.set(`${x},${y},${z}`, sid);
    sections[Math.floor((y - minY) / 16)] = true;
  };
  for (let x = 0; x < 16; x++) {
    for (let z = 0; z < 16; z++) {
      set(x, -64, z, bedrock);
      for (let y = -63; y < 0; y++) set(x, y, z, (x + y + z) % 13 === 0 ? ironOre : deepslate);
      for (let y = 0; y < 60; y++) set(x, y, z, stone);
      for (let y = 60; y < 63; y++) set(x, y, z, dirt);
      set(x, 63, z, x < 4 ? water : grass);
    }
  }
  const fakeCol = {
    minY,
    worldHeight,
    sections,
    getBlockStateId: (p) => blocks.get(`${p.x},${p.y},${p.z}`) || 0,
  };

  const packed = packChunkColumn(3, -5, fakeCol, vm);
  assert.ok(packed.byteLength < 1500, `压缩区块体积应 < 1.5KB，实际 ${packed.byteLength}B`);

  // 解压校验头与表面方块
  const raw = zlib.inflateRawSync(packed);
  assert.equal(raw.readInt32LE(0), 3);
  assert.equal(raw.readInt32LE(4), -5);
  assert.equal(raw.readInt16LE(8), -64);
  const secCount = raw.readUInt16LE(10);
  assert.equal(secCount, 8, "y=-64..63 共 8 个非空 section");

  // 验证最高可见 section (sy=48) 的 y=63 表面方块（dy=15）与草/水一致
  let off = 12;
  let foundSurface = false;
  for (let s = 0; s < secCount; s++) {
    const sy = raw.readInt16LE(off);
    const palLen = raw.readUInt16LE(off + 2);
    const bits = raw[off + 4];
    off += 5;
    const pal = [];
    for (let p = 0; p < palLen; p++) {
      pal.push(raw.readUInt16LE(off));
      off += 2;
    }
    const dataLen = bits === 0 ? 0 : (4096 * bits) >> 3;
    if (sy === 48) {
      foundSurface = true;
      const readIdx = (k) => {
        if (bits === 0) return pal[0];
        if (bits === 1) return pal[(raw[off + (k >> 3)] >> (k & 7)) & 1];
        if (bits === 2) return pal[(raw[off + (k >> 2)] >> ((k & 3) * 2)) & 3];
        if (bits === 4) return pal[(raw[off + (k >> 1)] >> ((k & 1) * 4)) & 15];
        if (bits === 8) return pal[raw[off + k]];
        return pal[raw.readUInt16LE(off + k * 2)];
      };
      // x=0, dy=15 (y=63), z=0 应为 water
      assert.equal(readIdx((15 << 8) | 0), vm.stateToVisual[water]);
      // x=8, dy=15 (y=63), z=0 应为 grass_block
      assert.equal(readIdx((15 << 8) | 8), vm.stateToVisual[grass]);
    }
    off += dataLen;
  }
  assert.ok(foundSurface, "应包含地表 section sy=48");
});

test("packChunkColumn：纯空气区块返回 0 section 紧凑包", () => {
  const vm = getVersionVisualMap("1.12.2");
  const emptyCol = { minY: 0, worldHeight: 256, sections: new Array(16).fill(null), getBlockStateId: () => 0 };
  const packed = packChunkColumn(0, 0, emptyCol, vm);
  const raw = zlib.inflateRawSync(packed);
  assert.equal(raw.readUInt16LE(10), 0);
  assert.ok(packed.byteLength < 32);
  void BlockShape;
});
