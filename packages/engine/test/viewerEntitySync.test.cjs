/* 3D 视角实体名牌同步单测（测编译产物 dist/viewer/entitySync.js）：
   覆盖延迟 metadata / 全息到达、走远后再走近回归、Citizens 移除 player_info 后按 UUID 恢复、无名盔甲架过滤等场景。 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { createEntitySyncState, syncViewerEntities } = require("../dist/viewer/entitySync.js");

const self = { id: 1, position: { x: 0, y: 64, z: 0 } };
const maxDistSq = 60 * 60;

test("延迟 metadata 到达：实体先生成无名，下一帧补齐 metadata[2] 时重新下发 added", () => {
  const state = createEntitySyncState();
  const zombie = {
    id: 101,
    uuid: "uuid-zombie-1",
    name: "zombie",
    position: { x: 5, y: 64, z: 5 },
    yaw: 0,
    width: 0.6,
    height: 1.95,
    metadata: {},
  };

  // 第 1 帧：metadata 未到
  let r = syncViewerEntities(state, [self, zombie], self, maxDistSq, () => false);
  assert.equal(r.added.length, 1);
  assert.equal(r.added[0][8], "");

  // 第 2 帧：metadata[2] 抵达
  zombie.metadata[2] = "§c火焰傀儡";
  r = syncViewerEntities(state, [self, zombie], self, maxDistSq, () => false);
  assert.equal(r.added.length, 1, "名称变化必须重发全量 added");
  assert.equal(r.added[0][8], "火焰傀儡");
  assert.equal(r.moved.length, 0);
});

test("走远后再走近：离开视距 removed，回来先无全息→全息盔甲架稍后加载时自动补全名牌", () => {
  const state = createEntitySyncState();
  const npc = {
    id: 202,
    uuid: "uuid-npc-202",
    type: "player",
    name: "player",
    username: "CIT-a1b2",
    position: { x: 8, y: 64, z: 0 },
    yaw: 0,
    metadata: {},
  };
  const stand = {
    id: 203,
    name: "armor_stand",
    position: { x: 8, y: 66.2, z: 0 },
    metadata: { 2: "§e装备强化师" },
  };

  // 1. 在场：解析到全息名
  let r = syncViewerEntities(state, [self, npc, stand], self, maxDistSq, () => false);
  assert.equal(r.added.length, 1);
  assert.equal(r.added[0][8], "装备强化师");

  // 2. 走远离开视距：服务端销毁客户端视角实体
  r = syncViewerEntities(state, [self], self, maxDistSq, () => false);
  assert.deepEqual(r.removed, [202]);

  // 3. 走近回来：第一帧只有 NPC（player_info 被移除了），尚无头顶盔甲架
  npc.username = "";
  npc.id = 302; // 即使服务端分配了新 entityId，只要同 UUID
  r = syncViewerEntities(state, [self, npc], self, maxDistSq, () => false);
  assert.equal(r.added.length, 1);
  assert.equal(r.added[0][8], "装备强化师", "走近首帧即通过 UUID 缓存恢复名牌，不显示 CIT/NPC");

  // 4. 全息盔甲架稍后到达并且文本更新（如动态状态变化）
  stand.id = 303;
  stand.metadata[2] = "§a装备强化师[可接取]";
  r = syncViewerEntities(state, [self, npc, stand], self, maxDistSq, () => false);
  assert.equal(r.added.length, 1);
  assert.equal(r.added[0][8], "装备强化师[可接取]", "新全息到达后覆盖为最新文本");
});

test("Citizens NPC 被移除 player_info 后按 UUID 保留皮肤键", () => {
  const state = createEntitySyncState();
  const skins = new Set(["NpcSkinOwner"]);
  const npc = {
    id: 401,
    uuid: "uuid-cit-skin",
    type: "player",
    name: "player",
    username: "NpcSkinOwner",
    position: { x: 4, y: 64, z: 4 },
    yaw: 0,
    metadata: {},
  };

  let r = syncViewerEntities(state, [self, npc], self, maxDistSq, (u) => skins.has(u));
  assert.equal(r.added[0][8], "NpcSkinOwner");
  assert.equal(r.added[0][9], 1, "首次应有皮肤");

  // 走远移除
  syncViewerEntities(state, [self], self, maxDistSq, (u) => skins.has(u));

  // 回来时 server 删了 player_info，entity.username 被清空
  npc.username = "";
  r = syncViewerEntities(state, [self, npc], self, maxDistSq, (u) => skins.has(u));
  assert.equal(r.added[0][8], "NpcSkinOwner");
  assert.equal(r.added[0][9], 1, "回来时通过 uuidSkinNameCache 保留皮肤标记");
  assert.equal(r.added[0].length, 10, "skinName 等于 displayName 时不冗余附加第 11 项");
});

test("无名盔甲架不污染附近 NPC 名字，且支持 1.19.4+ text_display 与 JSON 字符串名牌", () => {
  const state = createEntitySyncState();
  const npcWithUnnamedStand = {
    id: 501,
    uuid: "uuid-npc-501",
    type: "player",
    name: "player",
    username: "ShopKeeper",
    position: { x: 3, y: 64, z: 3 },
    yaw: 0,
  };
  const unnamedStand = {
    id: 502,
    name: "armor_stand",
    position: { x: 3, y: 65, z: 3 },
    metadata: {},
  };
  const jsonZombie = {
    id: 503,
    uuid: "uuid-z-503",
    name: "zombie",
    position: { x: -3, y: 64, z: 3 },
    yaw: 0,
    metadata: { 2: '{"text":"§6矿洞守卫"}' },
  };
  const villager = {
    id: 504,
    uuid: "uuid-v-504",
    name: "villager",
    position: { x: 10, y: 64, z: 10 },
    yaw: 0,
  };
  const textDisplay = {
    id: 505,
    name: "text_display",
    position: { x: 10, y: 66.3, z: 10 },
    metadata: { 23: '{"text":"§b宝石商人"}' },
  };

  const r = syncViewerEntities(
    state,
    [self, npcWithUnnamedStand, unnamedStand, jsonZombie, villager, textDisplay],
    self,
    maxDistSq,
    () => false,
  );
  const byId = Object.fromEntries(r.added.map((t) => [t[0], t]));
  assert.equal(byId[501][8], "ShopKeeper", "无名盔甲架不应冒充全息文字覆盖原本名字");
  assert.equal(byId[503][8], "矿洞守卫", "JSON 字符串 metadata[2] 解析干净");
  assert.equal(byId[504][8], "宝石商人", "1.19.4+ text_display 应可作为全息名牌关联");
});

test("动态血条名牌更新与同一 entityId 被不同实体类型复用均触发重发", () => {
  const state = createEntitySyncState();
  const mob = {
    id: 601,
    uuid: "uuid-mob-601",
    name: "zombie",
    position: { x: 2, y: 64, z: 2 },
    yaw: 0,
    width: 0.6,
    height: 1.95,
    metadata: { 2: "§c骷髅王 [100/100]" },
  };
  let r = syncViewerEntities(state, [self, mob], self, maxDistSq, () => false);
  assert.equal(r.added[0][8], "骷髅王 [100/100]");

  // 掉血后名牌动态刷新
  mob.metadata[2] = "§c骷髅王 [72/100]";
  r = syncViewerEntities(state, [self, mob], self, maxDistSq, () => false);
  assert.equal(r.added.length, 1);
  assert.equal(r.added[0][8], "骷髅王 [72/100]");

  // 同一 id 被另一种类实体直接复用（同帧替换）
  const cow = {
    id: 601,
    uuid: "uuid-cow-601",
    name: "cow",
    position: { x: 2, y: 64, z: 2 },
    yaw: 0,
    width: 0.9,
    height: 1.4,
    metadata: {},
  };
  r = syncViewerEntities(state, [self, cow], self, maxDistSq, () => false);
  assert.equal(r.added.length, 1);
  assert.equal(r.added[0][1], 2, "应更新为 kind=2 友好生物");
  assert.equal(r.added[0][8], "", "旧僵尸名牌不得残留到新生物上");
});

test("远处实体（>24格）降频至 5Hz 且过滤 <0.12 格微动，近处实体保持全帧率（名牌变更不受降频影响）", () => {
  const state = createEntitySyncState();
  const nearMob = {
    id: 701,
    uuid: "uuid-near-701",
    name: "zombie",
    position: { x: 8, y: 64, z: 0 },
    yaw: 0,
    metadata: {},
  };
  const farMob = {
    id: 702,
    uuid: "uuid-far-702",
    name: "zombie",
    position: { x: 36, y: 64, z: 0 },
    yaw: 0,
    metadata: {},
  };

  let r = syncViewerEntities(state, [self, nearMob, farMob], self, maxDistSq, () => false, 0);
  assert.equal(r.added.length, 2);

  // 奇数 tick=1：两个实体各自微移 0.05 格 → 近处正常触发 moved，远处被降频跳过
  nearMob.position.x = 8.05;
  farMob.position.x = 36.05;
  r = syncViewerEntities(state, [self, nearMob, farMob], self, maxDistSq, () => false, 1);
  assert.equal(r.moved.length, 1);
  assert.equal(r.moved[0][0], 701);

  // 偶数 tick=2：远处累计移动仍 < 0.12 格，依然过滤微动
  r = syncViewerEntities(state, [self, nearMob, farMob], self, maxDistSq, () => false, 2);
  assert.equal(r.moved.length, 0);

  // 偶数 tick=4：远处位移 >= 0.12 格时下发移动增量
  farMob.position.x = 36.15;
  r = syncViewerEntities(state, [self, nearMob, farMob], self, maxDistSq, () => false, 4);
  assert.equal(r.moved.length, 1);
  assert.equal(r.moved[0][0], 702);

  // 奇数 tick=5：远处实体名牌变更依然实时下发，不被降频延迟
  farMob.metadata[2] = "§e远方精英";
  r = syncViewerEntities(state, [self, nearMob, farMob], self, maxDistSq, () => false, 5);
  assert.equal(r.added.length, 1);
  assert.equal(r.added[0][8], "远方精英");
});

test("远处奇数帧仍处理皮肤、名称与尺寸，位移以最近一次下发的位置为准", () => {
  const state = createEntitySyncState();
  const player = {
    id: 801, uuid: "skin-test", name: "player", username: "Owner",
    position: { x: 28, y: 64, z: 0 }, metadata: { 2: "§e守卫" },
  };
  let available = false;
  const tick = frame => syncViewerEntities(state, [player], self, maxDistSq, name => available && name === "Owner", frame);
  const first = tick(0).added[0];
  assert.deepEqual(first, [801, 0, 28, 64, 0, 0, 0.6, 1.8, "守卫", 0]);
  player.position.x = 45.123;
  player.yaw = 1.2346;
  assert.deepEqual(tick(1), { added: [], moved: [], removed: [] });
  assert.deepEqual(tick(2).moved, [[801, 45.12, 64, 0, 1.235]]);
  available = true;
  player.position.x = 39;
  assert.deepEqual(tick(3).added, [[801, 0, 39, 64, 0, 1.235, 0.6, 1.8, "守卫", 1, "Owner"]]);
  assert.deepEqual(tick(4).moved, []);
  player.width = 0.8;
  player.height = 2;
  assert.deepEqual(tick(5).added, [[801, 0, 39, 64, 0, 1.235, 0.8, 2, "守卫", 1, "Owner"]]);
  available = false;
  assert.equal(tick(7).added[0].length, 10);
  player.position.x = 24;
  assert.deepEqual(tick(9).moved, [[801, 24, 64, 0, 1.235]]);
  assert.deepEqual(first, [801, 0, 28, 64, 0, 0, 0.6, 1.8, "守卫", 0]);
});

test("字符串、原地修改的 NBT 和 displayName 按优先级更新，不沿用已撤销的名称", () => {
  const state = createEntitySyncState();
  const mob = { id: 802, name: "villager", position: { x: 4, y: 64, z: 1 }, metadata: { 2: '{"text":"§a甲"}' } };
  const tick = () => syncViewerEntities(state, [mob], self, maxDistSq, () => false);
  assert.equal(tick().added[0][8], "甲");
  assert.deepEqual(tick().added, []);
  mob.metadata[2] = { value: { text: "乙", extra: [{ text: "1" }] } };
  assert.equal(tick().added[0][8], "乙1");
  mob.metadata[2].value.extra[0].text = "2";
  assert.equal(tick().added[0][8], "乙2");
  mob.metadata[2] = "CIT-ab12";
  mob.customName = "丙";
  assert.equal(tick().added[0][8], "丙");
  delete mob.customName;
  mob.displayName = { text: "丁" };
  assert.equal(tick().added[0][8], "丁");
  mob.displayName.text = "戊";
  assert.equal(tick().added[0][8], "戊");
  delete mob.displayName;
  assert.equal(tick().added[0][8], "村民");
  mob.metadata[2] = "长".repeat(40);
  assert.equal(tick().added[0][8], "长".repeat(32));
  mob.metadata[2] = `${"长".repeat(32)}末尾变化`;
  assert.deepEqual(tick().added, []);
  const longName = `${"名".repeat(31)}🌙${"尾".repeat(32768)}`;
  mob.uuid = "long-name";
  mob.metadata[2] = longName;
  assert.equal(tick().added[0][8], longName.slice(0, 32));
  mob.metadata[2] = "";
  mob.id++;
  assert.equal(tick().added[0][8], longName.slice(0, 32));
});

test("类型名缓存不屏蔽 type、displayName 和无 name 实体的旧版 kind 变化", () => {
  const state = createEntitySyncState();
  const mob = { id: 810, name: "ZoMbIe", position: { x: 0, y: 64, z: 1 } };
  const stand = { id: 811, kind: "ArmorStand", position: { x: 0, y: 66, z: 1 }, metadata: { 2: "旧版" } };
  const tick = () => syncViewerEntities(state, [mob, stand], self, maxDistSq, () => false).added.find(tuple => tuple[0] === mob.id);
  const first = tick();
  assert.equal(first[1], 1);
  assert.equal(first[8], "旧版");
  stand.kind = "other";
  assert.equal(tick()[8], "");
  mob.type = "player";
  assert.equal(tick()[1], 0);
  mob.type = "mob";
  mob.displayName = "Item";
  assert.equal(tick()[1], 3);
  mob.displayName = "Zombie";
  assert.equal(tick()[1], 1);
});

test("密集全息名牌在格内移动、跨格传送、文字变化和视距边缘都能重新关联", () => {
  const state = createEntitySyncState();
  const camera = { position: { x: 0, y: 64, z: 0 } };
  const mob = { id: 803, name: "zombie", position: { x: 0, y: 64, z: 0 }, metadata: { 2: "本体" } };
  const text = { id: 804, name: "text_display", position: { x: 0.1, y: 66, z: 0 }, metadata: { 23: '{"text":"甲"}' } };
  const others = Array.from({ length: 18 }, (_, index) => ({
    id: 900 + index, name: "armor_stand", position: { x: 10 + index, y: 66, z: 12 }, metadata: { 2: `远${index}` },
  }));
  const tick = () => syncViewerEntities(state, [mob, text, ...others], camera, maxDistSq, () => false, 1);
  assert.equal(tick().added[0][8], "甲");
  text.position.x = 1.7;
  mob.metadata[2] = "新本体";
  assert.equal(tick().added[0][8], "新本体");
  text.position.x = 1.599;
  assert.equal(tick().added[0][8], "甲");
  text.position.x = 1.601;
  assert.equal(tick().added[0][8], "新本体");
  mob.position.x = 60;
  text.position.x = 61;
  text.metadata[23] = "§b乙";
  assert.equal(tick().added[0][8], "乙");
  text.metadata[2] = "丙";
  assert.equal(tick().added[0][8], "丙");
  text.metadata[2] = "";
  text.metadata[23] = { value: "丁" };
  assert.equal(tick().added[0][8], "丁");
  text.metadata[23].value = "戊";
  assert.equal(tick().added[0][8], "戊");
  camera.position.x = -300;
  assert.deepEqual(tick().removed, [803]);
  assert.equal(state.holograms.stands.length, 0);
  camera.position.x = 0;
  text.position.y = 72;
  assert.equal(tick().added[0][8], "新本体");
});

test("相同 UUID、实体 ID 和对象在不同会话中独立恢复名牌与皮肤，换 UUID 不串名", () => {
  const first = createEntitySyncState();
  const second = createEntitySyncState();
  const npc = { id: 1000, uuid: "shared", name: "player", username: "Owner", position: { x: 5, y: 64, z: 1 } };
  const tick = state => syncViewerEntities(state, [npc], self, maxDistSq, () => true);
  assert.equal(tick(first).added[0][8], "Owner");
  npc.username = "";
  assert.deepEqual(tick(second).added[0].slice(8), ["NPC", 0]);
  npc.username = "§bOther";
  assert.deepEqual(tick(second).added[0].slice(8), ["Other", 1, "§bOther"]);
  npc.username = "";
  npc.id++;
  assert.deepEqual(tick(first).added[0].slice(8), ["Owner", 1]);
  assert.deepEqual(tick(second).added[0].slice(8), ["Other", 1, "§bOther"]);
  npc.uuid = "replacement";
  assert.deepEqual(tick(first).added[0].slice(8), ["NPC", 0]);
});

test("UUID 缓存超过容量后稳定帧不重复写，变序、同帧回读和部分离开保持淘汰顺序", () => {
  const state = createEntitySyncState();
  const players = Array.from({ length: 513 }, (_, index) => ({
    id: index + 2, uuid: `id${index}`, name: "player", username: `user${index}`, position: { x: 4, y: 64, z: 0 },
  }));
  const tick = entities => syncViewerEntities(state, entities, self, maxDistSq, () => true);
  tick(players);
  const caches = [state.uuidNameCache, state.uuidSkinNameCache];
  let writes = 0;
  for (const cache of caches) {
    assert.equal(cache.size, 512);
    assert.equal(cache.has("id0"), false);
    cache.set = function (key, value) {
      writes++;
      return Map.prototype.set.call(this, key, value);
    };
  }
  assert.deepEqual(tick(players), { added: [], moved: [], removed: [] });
  assert.equal(writes, 0);
  const alias = { ...players[1], id: 2000, username: "" };
  players[1].username = "Changed";
  const result = tick([players[1], alias, players[0], players[0]]);
  assert.deepEqual(result.added.find(tuple => tuple[0] === 2000).slice(8), ["Changed", 1]);
  assert.equal(result.removed.length, 511);
  for (const cache of caches) {
    assert.equal(cache.size, 512);
    assert.equal(cache.has("id2"), false);
    assert.deepEqual([...cache.keys()].slice(-2), ["id1", "id0"]);
  }
  alias.uuid = "id2";
  assert.deepEqual(tick([alias]).added[0].slice(8), ["NPC", 0]);
});

test("异常中断帧的待写名牌和皮肤不会在后续帧提交", () => {
  const state = createEntitySyncState();
  const player = { id: 42, name: "player", uuid: "old", username: "Alice", position: self.position };
  const bad = { ...player, id: 43, username: "Bob", uuid: "broken" };
  for (let frame = 0; frame < 32; frame++) {
    assert.throws(() => syncViewerEntities(state, [player, bad], self, maxDistSq, username => {
      if (username === "Bob") throw Error("interrupted");
      return true;
    }), /interrupted/);
  }
  syncViewerEntities(state, [], self, maxDistSq, () => true);
  assert.equal(state.uuidNameCache.size, 0);
  assert.equal(state.uuidSkinNameCache.size, 0);
  player.username = "";
  assert.deepEqual(syncViewerEntities(state, [player], self, maxDistSq, () => true).added[0].slice(8), ["NPC", 0]);
});

test("大量实体离场后清空跟踪状态和全息索引，回场只恢复容量内的 UUID", () => {
  const state = createEntitySyncState();
  const players = Array.from({ length: 2048 }, (_, index) => ({
    id: index + 2, uuid: `p${index}`, name: "player", username: `user${index}`, position: { x: index % 40, y: 64, z: 0 },
  }));
  const stands = Array.from({ length: 1024 }, (_, index) => ({
    id: index + 3000, name: "armor_stand", position: { x: index % 40, y: 66, z: 10 }, metadata: { 2: `标签${index}` },
  }));
  const tick = entities => syncViewerEntities(state, entities, self, maxDistSq, () => true);
  assert.equal(tick([...players, ...stands]).added.length, players.length);
  assert.deepEqual(tick([]).removed, players.map(player => player.id));
  assert.deepEqual(tick([]).removed, []);
  assert.equal(state.knownEntities.size, 0);
  assert.equal(state.holograms.stands.length, 0);
  assert.equal(state.holograms.cells.length, 0);
  assert.equal(state.uuidNameCache.size, 512);
  assert.equal(state.uuidSkinNameCache.size, 512);
  const back = [players[0], players.at(-1)].map(player => ({ ...player, username: "" }));
  assert.deepEqual(tick(back).added.map(tuple => tuple.slice(8)), [["NPC", 0], ["user2047", 1]]);
});

