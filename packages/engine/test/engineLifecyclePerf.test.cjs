const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { botManager } = require("../dist/botManager.js");
const { registerModuleHandlers } = require("../dist/api/moduleHandlers.js");
const BotInstance = require("../dist/BotInstance.js");
const mountScheduler = require("../dist/modules/scheduler.js");
const { mixin: restore } = require("../dist/instance/restore.js");
const { mixin: status } = require("../dist/instance/status.js");

test("20 号健康检查只计数，lite 不加载脚本，无人观看仍记录最后位置", (context) => {
  const manager = new botManager.constructor();
  const build = context.mock.method(manager, "buildSummary", () => { throw Error("unexpected summary"); });
  const load = context.mock.fn();
  for (let index = 0; index < 20; index++) {
    const config = { id: String(index), settings: { lite: true } };
    manager.configs.push(config);
    const inst = {
      config, pushOneShot() {}, loadGlobalScripts: load, hasWatchers: () => false,
      bot: index < 10 ? { entity: { position: { x: index, y: 65, z: 0 } } } : null,
      reconnectAttempts: 1, isExplicitlyQuitting: index >= 17, _fatalReason: index === 16 ? "test" : null,
    };
    manager.bots.set(config.id, inst);
    restore.restoreModules.call(inst, config.settings);
    status.updateStatus.call(inst);
    if (index < 10) assert.deepEqual(inst._lastAlivePos, inst.bot.entity.position);
  }
  for (let iteration = 0; iteration < 1440; iteration++) {
    assert.deepEqual(manager.healthCounts(), { total: 20, online: 10, reconnecting: 6 });
  }
  assert.equal(build.mock.callCount(), 0);
  assert.equal(load.mock.callCount(), 0);
});

test("空任务不轮询，增加与删除定时任务时使用同一计时器", (context) => {
  const start = context.mock.method(global, "setTimeout", () => ({}));
  const stop = context.mock.method(global, "clearTimeout", () => {});
  const intervals = context.mock.method(global, "setInterval", () => ({}));
  const inst = { config: { settings: { schedules: [] } } };
  mountScheduler(inst);
  assert.equal(start.mock.callCount(), 0);
  inst.config.settings.schedules.push({ time: "10:00", command: "hello" });
  inst.refreshScheduler();
  inst.refreshScheduler();
  assert.equal(start.mock.callCount(), 1);
  assert.equal(intervals.mock.callCount(), 0);
  inst.config.settings.schedules.length = 0;
  inst.refreshScheduler();
  inst.cleanupHooks[0]();
  assert.equal(stop.mock.callCount(), 1);
  assert.equal(inst.refreshScheduler, undefined);
});

test("共享注册表名称数组，挖矿开关只提交一次配置", async (context) => {
  const socket = new EventEmitter();
  const registry = { itemsArray: [{ name: "sample" }], blocksArray: [{ name: "block" }] };
  const cfg = { settings: {} };
  const inst = { config: cfg, bot: { version: "test" }, getMcData: () => registry,
    toggleAutoMine() { botManager.save(); } };
  context.mock.method(botManager, "getInstance", () => inst);
  context.mock.method(botManager, "getConfig", () => cfg);
  const writes = context.mock.method(require("../dist/storage.js"), "saveBots", () => {});
  registerModuleHandlers({}, socket);
  const names = () => new Promise((resolve) => socket.emit("module:action",
    { id: "test", module: "registry", action: "names" }, resolve));
  const first = await names();
  const second = await names();
  assert.equal(first.ok, true);
  assert.equal(first.data.items, second.data.items);
  assert.ok(Object.isFrozen(first.data.items));
  assert.equal(first.data.blocks, second.data.blocks);
  const result = await new Promise((resolve) => socket.emit("module:toggle",
    { id: "test", module: "automine", active: true, config: {} }, resolve));
  assert.equal(result.ok, true);
  assert.equal(writes.mock.callCount(), 1);
  assert.equal(cfg.settings.autoMine.active, true);
});

test("两端共用按键时仅最后释放者能松开，手动控制期间挂机让位", async (context) => {
  const inst = Object.create(BotInstance.prototype);
  const keys = {};
  inst.bot = { entity: {}, setControlState(key, value) { keys[key] = value; } };
  inst.setRawControl = (changes) => Object.assign(keys, changes);
  inst.config = { settings: {} };
  context.mock.method(botManager, "getInstance", () => inst);
  const control = (socket, active) => new Promise((resolve) => {
    socket.emit("module:action", { id: "bot", module: "move", action: "control", args: { forward: active } }, resolve);
  });
  for (const rawMove of [false, true]) {
    Object.defineProperty(inst, "rawMoveEnabled", { value: rawMove, configurable: true });
    const first = Object.assign(new EventEmitter(), { id: "first" });
    const second = Object.assign(new EventEmitter(), { id: "second" });
    registerModuleHandlers({}, first);
    registerModuleHandlers({}, second);
    for (const socket of [first, second]) assert.equal((await control(socket, true)).ok, true);
    assert.equal(inst.isBodyBusy(), true);
    assert.equal((await control(first, false)).ok, true);
    assert.equal(inst._manualControlStates.size, 1);
    assert.equal(keys.forward, true);
    second.emit("disconnect");
    assert.equal(keys.forward, false);
    assert.equal(inst.isBodyBusy(), false);
    assert.equal(inst._manualControlStates.size, 0);
  }
});

test("配置保存失败时，新增、修改和删除不提前改变实例或配置", (context) => {
  const manager = new botManager.constructor();
  const config = { id: "sample", username: "tester", host: "127.0.0.1", settings: { schedules: [] } };
  const stop = context.mock.fn();
  const spawn = context.mock.method(manager, "spawn", () => {});
  manager.configs.push(config);
  manager.configById.set(config.id, config);
  manager.bots.set(config.id, { stop, config });
  context.mock.method(require("../dist/storage.js"), "saveBots", () => { throw Error("ENOSPC"); });
  assert.throws(() => manager.addBot({ username: "other", host: "127.0.0.1" }), /ENOSPC/);
  assert.throws(() => manager.importData({ bots: [{ username: "other", host: "127.0.0.1" }] }), /ENOSPC/);
  assert.throws(() => manager.updateBot(config.id, { username: "changed", settings: { lite: true } }), /ENOSPC/);
  assert.throws(() => manager.deleteBot(config.id), /ENOSPC/);
  assert.equal(manager.getConfigs().length, 1);
  assert.equal(manager.configById.size, 1);
  assert.equal(manager.getConfig(config.id).username, "tester");
  assert.equal(manager.getConfig(config.id).settings.lite, undefined);
  assert.equal(stop.mock.callCount(), 0);
  assert.equal(spawn.mock.callCount(), 0);
});

test("删除后迟到的日志不会进入另一台同名账号的历史", () => {
  const manager = new botManager.constructor();
  manager.io = { engine: { clientsCount: 0 } };
  manager.configs.push({ id: "another", username: "tester" });
  const old = manager.makeBroadcaster("removed");
  old.emit("log", { user: "tester", msg: "stale" });
  assert.deepEqual(manager.getRecentOps("another"), []);
});

test("同连接连续切换世界丢弃旧回调，乱序完成的自动窗口不会覆盖新来源", async () => {
  const inst = Object.create(BotInstance.prototype);
  const bot = new EventEmitter();
  const sent = [];
  const pending = [];
  bot.chat = (msg) => sent.push(msg);
  Object.assign(inst, { bot, _epoch: 1, _worldEpoch: 1, config: { settings: { rejoinCommand: "/home" } },
    pushOneShot: (callback) => pending.push(callback), _autoGuiStack: [] });
  inst.setupEvents();
  bot.emit("spawn");
  inst._signScanCache = { signs: ["stale"] };
  bot.emit("spawn");
  assert.equal(inst._signScanCache, null);
  assert.equal(pending.length, 1);
  let finishOld;
  let finishNew;
  const old = inst.withAutoGui("old", () => new Promise((resolve) => { finishOld = resolve; }));
  inst._manualControlActive = true;
  inst._manualControlStates = new Map([["socket", new Set(["forward"])]]);
  bot.emit("spawn");
  assert.equal(inst.isBodyBusy(), false);
  assert.equal(inst._manualControlStates.size, 0);
  const current = inst.withAutoGui("new", () => new Promise((resolve) => { finishNew = resolve; }));
  finishOld();
  await old;
  assert.equal(inst.getAutoGuiSource(), "new");
  finishNew();
  await current;
  assert.equal(inst.getAutoGuiSource(), null);
  pending[0]();
  assert.deepEqual(sent, []);
  assert.equal(inst._worldEpoch, 3);
  inst._detachCoreEvents();
});
