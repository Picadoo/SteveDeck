const test = require("node:test");
const assert = require("node:assert/strict");
const { fleet, loadEngine } = require("./statusPerfBench.cjs");
const engine = loadEngine();

function clock(context, start = 1_750_000_000_000) {
  const original = Date.now;
  context.after(() => { Date.now = original; });
  let now = start;
  Date.now = () => now;
  return (elapsed) => { now += elapsed; };
}

test("无人时跳过快照与推送，仍跟踪死亡点、在线时长、热更新和后台记录", (context) => {
  const advance = clock(context);
  const received = [];
  const { manager, instances } = fleet(engine, 3, (...args) => received.push(args));
  const [first, second, third] = instances;
  manager.io.sockets.sockets.size = 0;
  const reloaded = [];
  for (const instance of instances) instance.reloadRulePacks = () => reloaded.push(instance.config.id);
  second.destroyed = true;
  third.bot = null;
  const delays = [];
  manager.scheduleBotLogsSave = (delay) => delays.push(delay);
  const snapshot = manager.buildSnapshot;
  manager.buildSnapshot = () => assert.fail("unexpected snapshot");
  first.config.testAdapter = { summary: () => assert.fail("unexpected summary") };
  first.updateStatus();
  const death = first._lastAlivePos;
  first.bot.entity.position.x = 1.25;
  first.updateStatus();
  assert.equal(death.x, 0);
  assert.deepEqual(first._lastAlivePos, { x: 1.25, y: 65, z: -0.25 });
  assert.equal(first._lastStatusSig, undefined);
  first.io.emit("status", { online: true });
  first.io.emit("script_progress", { step: 2 });
  first.io.emit("log", { msg: "hello", chat: true, time: "12:00" });
  first.io.emit("bot_error", { error: "synthetic" });
  assert.deepEqual(manager.getRecentChat(first.config.id), ["hello"]);
  assert.deepEqual(manager.getLogHistorySnapshot()[first.config.id].map((line) => line.level), ["chat", "error"]);
  assert.deepEqual(delays, [10000, 1000]);
  manager.refreshRulePacks();
  assert.deepEqual(reloaded, [first.config.id]);
  assert.deepEqual(received, []);
  advance(3500);
  delete first.config.testAdapter;
  manager.buildSnapshot = snapshot;
  assert.equal(manager.buildSnapshot()[0].todayOnlineSec, 3);
  manager.io.sockets.sockets.size = 1;
  manager.refreshRulePacks();
  first.updateStatus();
  assert.deepEqual(received.map(([event]) => event), ["bots:snapshot", "bot:status"]);
  assert.equal(received[0][1].bots.length, 3);
  assert.equal(received[1][1].bot.pos.x, 1);
});

test("静止去重遵循取整、延迟桶、30 秒心跳与切服重置，模块和配置原地变化能推送", (context) => {
  const advance = clock(context);
  const sent = [];
  const { instances: [instance] } = fleet(engine, 1, (event, payload) => {
    assert.equal(event, "bot:status");
    sent.push(payload.bot);
  });
  function changed() {
    const before = sent.length;
    instance.updateStatus();
    instance.updateStatus();
    assert.equal(sent.length, before + 1);
    return sent[before];
  }
  changed();
  instance.bot.entity.position.x = 0.99;
  instance.bot.health = 19.6;
  instance.bot.player.ping = 60;
  advance(29999);
  instance.updateStatus();
  assert.equal(sent.length, 1);
  advance(1);
  assert.equal(changed().ping, 60);
  instance._lastStatusSig = null;
  changed();
  instance.bot.player.ping = 63;
  assert.equal(changed().ping, 63);
  instance.bot.player.ping = NaN;
  changed();
  instance.bot.player = null;
  assert.equal(changed().ping, null);
  instance.bot.entity.position.z = -1.01;
  assert.equal(changed().pos.z, -2);
  instance.bot.health = 17.3;
  assert.equal(changed().health, 17);
  instance.bot.food--;
  assert.equal(changed().food, 17);
  instance.bot.experience.level++;
  assert.equal(changed().level, 4);
  for (const [task, flag] of [
    ["autoMineTask", "automine"], ["farmTask", "autofarm"], ["mobHunterTask", "mobhunter"],
    ["followTask", "follow"], ["trashCleanerTask", "trashcleaner"], ["autoChatTask", "autochat"],
    ["playerWatchTask", "playerwatch"],
  ]) {
    instance[task] = { active: true };
    assert.equal(changed().modules[flag], true);
    instance[task].active = false;
    assert.equal(changed().modules[flag], false);
  }
  instance.fishingActive = true;
  assert.equal(changed().modules.fishing, true);
  for (const field of ["enabled", "antiKb", "attackPlayers", "attackMobs", "range", "maxTargets"]) {
    instance.combatConfig[field] = field === "range" || field === "maxTargets" ? 6 : true;
    assert.equal(changed().modules.combat, true);
  }
  instance._customJs = { name: "one" };
  assert.equal(changed().modules.script, "JS:one");
  instance._runningScript = { name: "two" };
  assert.equal(changed().modules.script, "two");
  instance.config.settings.schedules.push({ time: "09:00" });
  changed();
  instance.config.settings.reconnectDelay = 7;
  changed();
  instance.savedLocations.push({ id: "new", name: "new", x: 0, y: 1, z: 2 });
  assert.equal(changed().savedLocations.length, 1);
});

test("同名异服按绑定 ID 路由，模块不改源对象，未知连接数继续发送，已删账号不回落", () => {
  const received = [];
  const { manager, instances: [first, second] } = fleet(engine, 2, (...args) => received.push(args));
  delete manager.io.sockets;
  delete manager.io.engine;
  assert.equal(second.hasWatchers(), true);
  const payload = Object.freeze({ user: "same", _bid: first.config.id, progress: 2 });
  second.io.to("ignored").to("admin").emit("script_progress", payload);
  assert.deepEqual(received.shift(), ["script_progress", { ...payload, _bid: second.config.id }]);
  second.io.emit("status", { ...payload, get unused() { return assert.fail("status copied payload"); } });
  assert.equal(received.shift()[1].bot.id, second.config.id);
  const legacy = manager.makeBroadcaster();
  legacy.emit("status", { _bid: second.config.id });
  assert.equal(received.shift()[1].bot.id, second.config.id);
  legacy.emit("status", { user: "same" });
  assert.equal(received.shift()[1].bot.id, first.config.id);
  second.stop = () => {};
  assert.ok(manager.deleteBot(second.config.id));
  assert.deepEqual(received.shift(), ["bot:deleted", { id: second.config.id }]);
  second.io.emit("status", payload);
  second.io.emit("log", { user: "same", msg: "stale" });
  assert.deepEqual(manager.getRecentOps(first.config.id), []);
  manager.io.engine = { clientsCount: 0 };
  assert.equal(first.hasWatchers(), false);
  first.stop = () => {};
  assert.ok(manager.deleteBot(first.config.id));
  assert.deepEqual(received, []);
});

test("多号快照实时反映跨日计时、重连、模块和地点变化，屏蔽私有字段且不共享结果", (context) => {
  const advance = clock(context, Date.UTC(2026, 0, 1, 15, 59, 57));
  const { manager, instances: [first, second] } = fleet(engine, 2);
  const location = { id: "base", name: "home", x: 2, y: 64, z: -5, steps: [{ privateStep: true }] };
  first.config.loginPassword = "synthetic-only";
  first.config.settings.scripts = { privateScript: "synthetic-only" };
  first.config.testAdapter = { summary: (cfg) => ({ id: cfg.id, menu: cfg.settings.lite }) };
  first.savedLocations.push(null, {}, { ...location, x: Infinity }, location);
  first.autoChatTask = { active: false };
  first.bot.entity.attributes = { "generic.maxHealth": { value: 35.6 } };
  const initial = manager.buildSnapshot();
  assert.deepEqual(initial.map((bot) => bot.id), [first.config.id, second.config.id]);
  assert.equal(initial[0].maxHealth, 36);
  assert.equal(initial[0].uptime, 12);
  assert.equal(initial[0].savedLocations.length, 1);
  assert.equal(initial[0].savedLocations[0].stepCount, 1);
  assert.doesNotMatch(JSON.stringify(initial), /synthetic-only|privateStep|loginPassword|privateScript/);
  assert.equal(Object.hasOwn(initial[0], "activeRulePacks"), false);
  location.name = "renamed";
  location.steps.push({});
  first.autoChatTask.active = true;
  first.config.settings.lite = true;
  first.bot.entity.position.x = 4.3;
  first._connEpoch++;
  advance(2000);
  const current = manager.buildSnapshot()[0];
  assert.deepEqual(current, manager.buildSummary(first.config));
  assert.equal(current.serverAdapter.menu, true);
  assert.equal(current.modules.autochat, true);
  assert.equal(current.savedLocations[0].name, "renamed");
  assert.equal(current.savedLocations[0].stepCount, 2);
  assert.equal(current.pos.x, 4);
  assert.equal(current.connEpoch, 2);
  assert.equal(current.todayOnlineSec, 2);
  assert.equal(current.uptime, 14);
  assert.equal(initial[0].savedLocations[0].name, "home");
  assert.equal(initial[0].modules.autochat, false);
  assert.equal(initial[0].pos.x, 0);
  current.savedLocations[0].name = "mutated";
  advance(2000);
  const afterMidnight = manager.buildSnapshot()[0];
  assert.equal(afterMidnight.todayOnlineSec, 1);
  assert.equal(afterMidnight.uptime, 16);
  assert.equal(afterMidnight.savedLocations[0].name, "renamed");
  first.bot = null;
  first.reconnectAttempts = 1;
  first.maxReconnectAttempts = 4;
  const offline = manager.buildSnapshot()[0];
  assert.equal(offline.reconnecting, true);
  assert.equal(offline.uptime, null);
  assert.equal(offline.pos, null);
  advance(4000);
  first._fatalReason = "synthetic";
  assert.equal(manager.buildSnapshot()[0].reconnecting, false);
  manager.bots.delete(first.config.id);
  first.config.settings.savedLocations = [location];
  const stopped = manager.buildSnapshot()[0];
  assert.equal(stopped.todayOnlineSec, 1);
  assert.deepEqual(stopped.modules, {});
  assert.equal(stopped.savedLocations[0].stepCount, 2);
});

test("损坏的地点列表不影响其余账号的状态快照", () => {
  const { manager, instances: [first, second] } = fleet(engine, 2);
  first.savedLocations = { length: 4294967296 };
  second.savedLocations = [null, { x: "invalid", y: 0, z: 0 }, { id: "valid", x: 1, y: 2, z: 3 }];
  const snapshot = manager.buildSnapshot();
  assert.deepEqual(snapshot[0].savedLocations, []);
  assert.deepEqual(snapshot[1].savedLocations.map(location => location.id), ["valid"]);
});

test("规则绑定和禁用名单按号判断，版本仅在本轮复用，更新后立即可见", () => {
  const { manager, instances: [first, second, third] } = fleet(engine, 3);
  const pack = { id: "shared", name: "v1" };
  const saved = engine.store.saveRulePack(pack);
  for (const config of manager.configs) config.settings.rulePackIds = [pack.id];
  third.config.settings.disabledRulePackIds = [pack.id];
  const initial = manager.buildSnapshot();
  assert.deepEqual(initial[0].activeRulePacks, [{ ...pack, rev: saved.rev }]);
  assert.deepEqual(initial[0].activeRulePacks, initial[1].activeRulePacks);
  assert.equal(Object.hasOwn(initial[2], "activeRulePacks"), false);
  initial[0].activeRulePacks[0].name = "mutated";
  assert.equal(initial[1].activeRulePacks[0].name, "v1");
  first.config.settings.rulePackIds.length = 0;
  third.config.settings.disabledRulePackIds.length = 0;
  const updated = engine.store.saveRulePack({ ...pack, name: "v2" });
  assert.notEqual(updated.rev, saved.rev);
  const next = manager.buildSnapshot();
  assert.equal(next[0].activeRulePacks, undefined);
  assert.deepEqual(next[1], manager.buildSummary(second.config));
  assert.deepEqual(next[2].activeRulePacks, [{ ...pack, name: "v2", rev: updated.rev }]);
  assert.equal(initial[1].activeRulePacks[0].rev, saved.rev);
});
