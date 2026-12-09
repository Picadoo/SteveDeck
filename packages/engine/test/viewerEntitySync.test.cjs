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

