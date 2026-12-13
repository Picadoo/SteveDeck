const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { createRequire } = require("node:module");
const { Vec3 } = require("vec3");
const chunkFactory = createRequire(require.resolve("mineflayer"))("prismarine-chunk");
const { getVersionVisualMap } = require("../dist/viewer/blockVisuals");
const { packChunkColumn } = require("../dist/viewer/chunkPacker");
const { createEntitySyncState, syncViewerEntities } = require("../dist/viewer/entitySync");
const { botManager } = require("../dist/botManager");
const benchmark = process.env.STEVEDECK_BENCH === "1";

async function measure(label, repetitions, run) {
  if (!benchmark) return;
  const samples = [];
  for (let round = 0; round < 8; round++) {
    global.gc?.();
    const start = performance.now();
    const cpu = process.cpuUsage();
    for (let index = 0; index < repetitions; index++) await run(index);
    const elapsed = performance.now() - start;
    const usage = process.cpuUsage(cpu);
    if (round) samples.push({ elapsed, cpu: (usage.user + usage.system) / 1000 });
  }
  const median = (key) => samples.map((sample) => sample[key]).sort((first, second) => first - second)[3].toFixed(2);
  console.log(`${label} iterations=${repetitions} median_ms=${median("elapsed")} median_cpu_ms=${median("cpu")}`);
}

function terrain(version) {
  const Chunk = chunkFactory(version);
  const column = new Chunk();
  const data = require("minecraft-data")(version);
  const origin = column.minY ?? 0;
  const stone = data.blocksByName.stone.defaultState;
  const dirt = data.blocksByName.dirt.defaultState;
  const position = new Vec3(0, 0, 0);
  for (let index = 0; index < 8 * 4096; index++) {
    position.x = index & 15;
    position.z = (index >> 4) & 15;
    position.y = origin + (index >> 8);
    if (index >= 7 * 4096 && (index % 17) < 3) continue;
    column.setBlockStateId(position, index > 5 * 4096 && index % 7 === 0 ? dirt : stone);
  }
  return column;
}

function reference(column, visualMap) {
  return packChunkColumn(2, -3, {
    minY: column.minY, worldHeight: column.worldHeight,
    getBlockStateId: (pos) => column.getBlockStateId(pos),
  }, visualMap);
}

for (const version of ["1.8.8", "1.12.2", "1.16.5", "1.20.1", "1.21.4"]) {
  test(`真实 ${version} 区块打包与逐格读取逐字节一致，原地修改立即可见`, async () => {
    const column = terrain(version);
    const visualMap = getVersionVisualMap(version);
    const pack = () => packChunkColumn(2, -3, column, visualMap);
    const packed = pack();
    assert.deepEqual(packed, reference(column, visualMap));
    if (version === "1.12.2" || version === "1.20.1") await measure(`terrain-${version}`, 100, pack);
    column.setBlockStateId(new Vec3(0, column.minY ?? 0, 0), 0);
    assert.notDeepEqual(pack(), packed);
    assert.deepEqual(pack(), reference(column, visualMap));
    if (version === "1.20.1") {
      const empty = new (chunkFactory(version))();
      await measure("empty-1.20.1", 100, () => packChunkColumn(2, -3, empty, visualMap));
    }
  });
}

test("局部调色板跨版本保留高位、重复颜色、透明段和自定义读取行为", () => {
  for (const version of ["1.12.2", "1.16.5", "1.20.1"]) {
    for (const count of [16, 26, 160]) {
      const column = new (chunkFactory(version))();
      const origin = column.minY ?? 0;
      const visualMap = {
        stateToVisual: Uint16Array.from({ length: 256 }, (_, index) => index % 13),
        isOpaque: Uint8Array.from({ length: 13 }, (_, index) => Number(index > 2)),
      };
      for (let index = 0; index < 4096; index++) {
        const position = new Vec3(index & 15, origin + (index >> 8), (index >> 4) & 15);
        column.setBlockStateId(position, (index * 17) % count);
      }
      const section = column.sections[0];
      const reader = section.data.data instanceof Uint32Array ? section.data : section.data.data;
      assert.equal(reader.bitsPerValue, Math.ceil(Math.log2(count)));
      const pack = () => packChunkColumn(2, -3, column, visualMap);
      assert.deepEqual(pack(), reference(column, visualMap));
      visualMap.isOpaque.fill(0);
      assert.deepEqual(pack(), reference(column, visualMap));
      reader.get = () => 1;
      assert.deepEqual(pack(), reference(column, visualMap));
      delete reader.get;
      reader.data.fill(0);
      assert.deepEqual(pack(), reference(column, visualMap));
    }
  }
});

test("全局调色板、单一方块段和自定义读法都与逐格读取一致", () => {
  for (const version of ["1.12.2", "1.20.1"]) {
    const column = new (chunkFactory(version))();
    const visualMap = getVersionVisualMap(version);
    const pack = () => packChunkColumn(2, -3, column, visualMap);
    const origin = column.minY ?? 0;
    for (let index = 0; index < 300; index++) {
      column.setBlockStateId(new Vec3(index & 15, origin + (index >> 8), (index >> 4) & 15), index + 1);
    }
    if (version === "1.20.1") column.sections[1].data.value = 1;
    assert.deepEqual(pack(), reference(column, visualMap));
    column.getBlockStateId = () => 0;
    assert.deepEqual(pack(), reference(column, visualMap));
  }
  class CustomColumn {
    minY = 0;
    worldHeight = 32;
    sections = [
      { data: { unknown: true } },
      { get data() { throw new Error("unavailable"); } },
    ];
    getBlockStateId(pos) { return pos.x + pos.y === 17 ? 1 : 0; }
  }
  const custom = new CustomColumn();
  const visualMap = getVersionVisualMap("1.20.1");
  assert.deepEqual(packChunkColumn(2, -3, custom, visualMap), reference(custom, visualMap));
});

test("密集实体静止后不产生增量，原地更新标牌和移除实体下一帧生效", async () => {
  const self = { id: 0, position: { x: 0, y: 64, z: 0 } };
  const state = createEntitySyncState();
  const entities = [];
  for (let index = 0; index < 300; index++) {
    const position = { x: (index % 20) * 3 - 30, y: 64, z: Math.floor(index / 20) * 3 - 21 };
    entities.push({ id: index + 1, name: "villager", position });
    entities.push({ id: index + 501, name: "armor_stand", position: { ...position, y: 66 },
      metadata: { 2: JSON.stringify({ text: `标签${index}` }) } });
  }
  const frame = (tick) => syncViewerEntities(state, entities, self, 3600, () => false, tick);
  assert.equal(frame(0).added.length, 300);
  assert.deepEqual(frame(1), { added: [], moved: [], removed: [] });
  await measure("entities-600", 200, frame);
  entities[1].metadata[2] = "新名字";
  assert.equal(frame(2).added[0][8], "新名字");
  entities[1].position.x += 8;
  assert.equal(frame(3).added[0][8], "村民");
  entities.shift();
  assert.deepEqual(frame(4).removed, [1]);
});

test("名牌索引复用时读取动态 NBT、处理异常元数据并释放已移除的标牌", () => {
  const self = { id: 0, position: { x: 0, y: 64, z: 0 } };
  const state = createEntitySyncState();
  const mob = { id: 1, name: "villager", position: self.position };
  const labels = Array.from({ length: 20 }, (_, index) => ({
    id: 2 + index, name: "armor_stand", position: { x: index * 3, y: 66, z: 0 },
    metadata: { 2: { value: { text: `名称${index}` } } },
  }));
  const frame = () => syncViewerEntities(state, [mob, ...labels], self, 3600, () => false);
  assert.equal(frame().added[0][8], "名称0");
  const lookup = state.holograms.lookup;
  labels[0].metadata[2].value.text = "改名";
  assert.equal(frame().added[0][8], "改名");
  assert.equal(state.holograms.lookup, lookup);
  labels[0].position = { x: 0.5, y: 70, z: 0 };
  assert.equal(frame().added[0][8], "村民");
  labels[0].position.y = 66;
  labels[0].customName = "回退";
  Object.defineProperty(labels[0], "metadata", { get() { throw new Error("invalid metadata"); } });
  assert.equal(frame().added[0][8], "回退");
  labels.length = 0;
  assert.equal(frame().added[0][8], "村民");
  assert.equal(state.holograms.stands.length, 0);
  assert.equal(state.holograms.cells.length, 0);
  assert.notEqual(state.holograms.lookup, lookup);
});

test("20 号日志连续落盘保持逐条内容和顺序，含转义、中文和富文本", async (context) => {
  const manager = new botManager.constructor();
  manager.io = { engine: { clientsCount: 0 } };
  manager.scheduleBotLogsSave = () => {};
  let body;
  context.mock.method(fs.promises, "writeFile", async (_path, content) => { body = content; });
  context.mock.method(fs.promises, "rename", async () => {});
  const senders = Array.from({ length: 20 }, (_, index) => {
    const id = `bot-${index}`;
    manager.configById.set(id, { id, settings: {} });
    return manager.makeBroadcaster(id);
  });
  const append = (sender, index) => sender.emit("log", {
    msg: `第${index}条\n消息 "测试" \\ ${"日志正文".repeat(12)}`, time: "10:00:00", chat: true,
  });
  for (const sender of senders) {
    for (let index = 0; index < 200; index++) append(sender, index);
  }
  const snapshot = async (index) => {
    for (const sender of senders) append(sender, index);
    await manager.writeBotLogs();
    Buffer.byteLength(body);
  };
  await snapshot(200);
  assert.deepEqual(JSON.parse(body), JSON.parse(JSON.stringify(manager.botLogSnapshot())));
  await measure("logs-20x200", 50, snapshot);
  senders[0].emit("log", { msg: "富文本", time: "10:00:01", segments: [{ text: "详情" }] });
  manager.configById.get("bot-1").settings.lite = true;
  await snapshot(201);
  const parsed = JSON.parse(body);
  assert.equal(parsed.bots["bot-1"].length, 80);
  assert.equal(parsed.bots["bot-0"].length, 200);
  assert.deepEqual(parsed, JSON.parse(JSON.stringify(manager.botLogSnapshot())));
});
