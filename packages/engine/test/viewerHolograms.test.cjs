require("tsx/cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const { hologramNameFor } = require("../src/utils/entityName.js");
const { collectHologramStands, createEntitySyncState, syncViewerEntities } = require("../src/viewer/entitySync.ts");

const self = { id: 1, position: { x: 0, y: 64, z: 0 } };
const radiusSq = 60 ** 2;
const stand = (id, x, y, z) => ({
  id,
  name: "armor_stand",
  position: { x, y, z },
  metadata: { 2: `§a标记${id}` },
});
const mob = (id, x, z, height = 1.8) => ({ id, name: "zombie", height, position: { x, y: 64, z } });

test("密集名牌与逐个扫描一致，跨桶平局按输入顺序，保留负坐标和视距边缘", () => {
  let seed = 140011;
  function coord() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed / 2 ** 32 - 0.5) * 24;
  }
  const mobs = Array.from({ length: 250 }, (_, index) => mob(100 + index, coord(), coord(), 1.8 + coord() / 10));
  const stands = Array.from({ length: 600 }, (_, index) => stand(1000 + index, coord(), 66 + coord() / 5, coord()));
  mobs.push(mob(400, -20, -2), mob(401, 60, 0), mob(402, 0, -30), mob(403, 20, 0));
  stands.push(
    stand(2000, -19.75, 66, -2), stand(2001, -20.25, 66, -2),
    stand(2002, 61.5, 66, 0), stand(2003, 1.6, 66, -30),
    stand(2004, 20, 63.5, 0), stand(2005, 20, 68, 0), stand(2006, 20, 66, 1.6001),
  );
  for (const order of [stands, stands.slice().reverse()]) {
    const raw = [self, ...mobs, ...order];
    const flat = collectHologramStands(raw, self, self.position, radiusSq);
    const { added } = syncViewerEntities(createEntitySyncState(), raw, self, radiusSq, () => false);
    assert.deepEqual(added.map((entry) => entry[8]), mobs.map((entity) => hologramNameFor(entity, flat) || ""));
    assert.deepEqual(added.slice(-4).map((entry) => entry[8]), [
      order === stands ? "标记2000" : "标记2001", "标记2002", "标记2003", "",
    ]);
  }
});

test("远离实体的名牌只在建索引时读取坐标，下一帧移动和改名立即生效", () => {
  const state = createEntitySyncState();
  const mobs = Array.from({ length: 100 }, (_, index) => mob(100 + index, 0, 0));
  let reads = 0;
  const stands = Array.from({ length: 100 }, (_, index) => ({
    ...stand(1000 + index, 0, 66, 0),
    position: { get x() { reads++; return 30; }, y: 66, z: 10 },
  }));
  const raw = [self, ...mobs, ...stands];
  const sync = () => syncViewerEntities(state, raw, self, radiusSq, () => false);
  assert.equal(sync().added.length, mobs.length);
  assert.ok(reads <= 4 * stands.length, `远处名牌 x 坐标被读取 ${reads} 次`);
  stands[0].position = { x: -0.1, y: 66, z: 0 };
  stands[0].metadata[2] = "§b新名";
  const updated = sync();
  assert.equal(updated.added.length, mobs.length);
  assert.ok(updated.added.every((entry) => entry[8] === "新名"));
  assert.deepEqual(sync().added, []);
});
