const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const parent = fs.realpathSync(os.tmpdir());
const root = fs.mkdtempSync(path.join(parent, "stevedeck-rule-stats-"));
const originalDir = process.env.MCBOT_DATA_DIR;
process.env.MCBOT_DATA_DIR = root;
process.env.TSX_DISABLE_CACHE = "1";
require("tsx/cjs");
const storage = require("../src/storage");
const storageModule = require.cache[require.resolve("../src/storage")];
const adapterFile = require.resolve("../src/adapters/index.js");
const adapters = { getServerAdapter: () => null };
require.cache[adapterFile] = { id: adapterFile, filename: adapterFile, loaded: true, exports: adapters };
const store = require("../src/rulePacks/store");
const { createRulePackRuntime } = require("../src/rulePacks/runtime");
const installMonitor = require("../src/modules/message_monitor");

const rule = {
  id: "items", label: "物品", enabled: true, pattern: "(\\w+)x(\\d+)",
  keyGroup: 1, valueGroup: 2, numberMode: true, agg: "sum", persist: true,
};
const pack = {
  id: "demo", name: "Demo", monitorRules: [rule],
  classify: { ruleId: rule.id, buckets: [{ key: "first", label: "一" }], escapeRegex: "escape" },
  pricing: { ruleId: rule.id, prices: { ore: 2 } },
};

test.beforeEach((context) => {
  process.env.MCBOT_DATA_DIR = fs.mkdtempSync(path.join(root, "data-"));
  context.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1700000000000 });
  storageModule.exports = { ...storage };
  store.saveRulePack(pack);
});
test.afterEach(async () => {
  await storage.drainSnapshots();
  storageModule.exports = storage;
});
test.after(() => {
  if (originalDir === undefined) delete process.env.MCBOT_DATA_DIR;
  else process.env.MCBOT_DATA_DIR = originalDir;
  if (path.dirname(root) === parent && fs.realpathSync(root) === root) fs.rmSync(root, { recursive: true });
});

function makeInstance(manual = []) {
  return {
    bot: Object.assign(new EventEmitter(), { username: "demo", entity: {} }),
    config: { id: "bot", settings: { rulePackIds: [pack.id], monitorRules: manual } },
    hasWatchers: () => true,
    io: { events: [], to() { return this; }, emit(event, data) { this.events.push({ event, data }); } },
    cleanupHooks: [],
  };
}

function monitor(context, manual) {
  const instance = makeInstance(manual);
  installMonitor(instance);
  context.after(() => {
    for (const cleanup of instance.cleanupHooks) cleanup();
  });
  return instance;
}

function captureWrites() {
  const sync = [];
  const queued = [];
  storageModule.exports.saveRulePackStats = (_id, data) => {
    sync.push(structuredClone(data));
    return true;
  };
  storageModule.exports.queueRulePackStats = (_id, data) => {
    const snapshot = structuredClone(data);
    return new Promise((resolve, reject) => {
      queued.push({ resolve, reject, data: snapshot });
    });
  };
  return { sync, queued };
}

test("空闲、只读、无关命中、手动规则覆盖和干净关闭均不写盘", (context) => {
  const writes = captureWrites();
  const instance = monitor(context, [{ ...rule, id: "other", pattern: "other", persist: false }]);
  instance.bot.emit("message", "other");
  instance.getMonitor();
  instance.reloadRulePacks();
  context.mock.timers.tick(90000);
  instance.setMonitorRules([{ ...rule, persist: false }]);
  instance.bot.emit("message", "orex5 escape");
  assert.equal(instance.getMonitor().stats.items.total, 5);
  context.mock.timers.tick(30000);
  instance.resetMonitorStats();
  instance.cleanupHooks[0]();
  assert.deepEqual(writes, { sync: [], queued: [] });
});

test("20 号静止一天不创建统计轮询，首个命中启动定时器，成功后立即回收", async (context) => {
  const { queued, sync } = captureWrites();
  const start = context.mock.method(global, "setInterval");
  const clear = context.mock.method(global, "clearInterval");
  const instances = Array.from({ length: 20 }, () => monitor(context));
  context.mock.timers.tick(86400000);
  assert.equal(start.mock.callCount(), 0);
  assert.equal(queued.length + sync.length, 0);
  instances[0].bot.emit("message", "orex2");
  instances[0].bot.emit("message", "orex3");
  assert.equal(start.mock.callCount(), 1);
  context.mock.timers.tick(30000);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].data.monitorStats.items.total, 5);
  queued[0].resolve(true);
  await Promise.resolve();
  assert.equal(clear.mock.callCount(), 1);
});

test("高基数消息保留前 500 个分类，满额后仍累计总数和已有分类，重置恢复配额", (context) => {
  captureWrites();
  const instance = monitor(context);
  const messages = Array.from({ length: 5000 }, (_, index) => `item${index}x1`);
  let fishingReads = 0;
  let windowReads = 0;
  instance.getFishingStats = () => { fishingReads++; return {}; };
  Object.defineProperty(instance.bot, "currentWindow", { get() { windowReads++; return null; } });
  const samples = [];
  const rounds = process.env.STEVEDECK_BENCH === "1" ? 8 : 1;
  for (let round = 0; round < rounds; round++) {
    if (round) instance.resetMonitorStats();
    if (rounds > 1) global.gc?.();
    const start = performance.now();
    for (const message of messages) instance.bot.emit("message", message);
    if (round) samples.push(performance.now() - start);
  }
  if (samples.length) {
    const median = samples.sort((first, second) => first - second)[3];
    console.log(`monitor-5000 median_ms=${median.toFixed(2)} fishing_reads=${fishingReads / rounds} window_reads=${windowReads / rounds}`);
  }
  instance.bot.emit("message", "item0x7");
  const stats = instance.getMonitor().stats.items;
  assert.equal(stats.total, 5007);
  assert.equal(stats.byKey.item0.total, 8);
  assert.equal(Object.keys(instance._monitorStats.items.byKey).length, 500);
  const bucket = stats.packBuckets.buckets[0];
  assert.equal(bucket.total, 5007);
  assert.equal(bucket.byName.item0.count, 8);
  assert.equal(bucket.byName.item500, undefined);
  assert.equal(Object.keys(bucket.byName).length, 500);
  instance.resetMonitorStats();
  instance.bot.emit("message", "item500x2");
  assert.equal(instance.getMonitor().stats.items.byKey.item500.total, 2);
  assert.equal(instance.getMonitor().stats.items.packBuckets.buckets[0].byName.item500.count, 2);
  assert.equal(fishingReads, 0);
  assert.equal(windowReads, 0);
});

test("分类按需读取窗口和咬钩记录，每次匹配最多一次，重载按新价格重新估值", (context) => {
  captureWrites();
  const configure = (price) => store.saveRulePack({
    ...pack,
    classify: { ruleId: rule.id, buckets: [1, 5].map((seconds) => ({
      key: `bite${seconds}`, label: `咬钩${seconds}`, when: { windowTitleRegex: "背包", recentBiteSec: seconds },
    })) },
    pricing: { ruleId: rule.id, regexPrices: [{ pattern: "^ore", price }] },
  });
  configure(2);
  const instance = monitor(context);
  let fishingReads = 0;
  let windowReads = 0;
  const evidence = { bite: true, at: Date.now() - 2000 };
  instance.getFishingStats = () => { fishingReads++; return { lastReelEvidence: evidence }; };
  Object.defineProperty(instance.bot, "currentWindow", { get() { windowReads++; return { title: "背包" }; } });
  instance.bot.emit("message", "orex4");
  assert.equal(instance.getMonitor().stats.items.packBuckets.buckets[1].total, 4);
  evidence.at = Date.now();
  instance.bot.emit("message", "orex3");
  evidence.bite = false;
  instance.bot.emit("message", "orex2");
  const stats = instance.getMonitor().stats.items.packBuckets;
  assert.equal(stats.buckets[2].total, 2);
  assert.equal(stats.totalValue, 18);
  assert.equal(stats.recentItems, 3);
  assert.equal(fishingReads, 3);
  assert.equal(windowReads, 3);
  configure(5);
  const reloaded = instance.reloadRulePacks().stats.items.packBuckets;
  assert.equal(reloaded.totalValue, 45);
  assert.equal(reloaded.recentValuePerHour, stats.recentValuePerHour * 2.5);
});

test("分组后的聊天、命中和空闲联动按顺序触发，重置和热移除立即生效", (context) => {
  const simple = { ...pack, monitorRules: [{ ...rule, persist: false }] };
  const reaction = (id, trigger) => ({
    id, enabled: true, trigger, action: { type: "cmd", command: `/demo ${id}` },
  });
  store.saveRulePack({
    ...simple,
    reactions: [
      reaction("chat", { type: "chat_regex", pattern: "ore" }),
      reaction("first", { type: "rule_hit", ruleId: rule.id }),
      reaction("other", { type: "rule_hit", ruleId: "unrelated" }),
      reaction("second", { type: "rule_hit", ruleId: rule.id, bucketKey: "first" }),
      reaction("idle", { type: "idle_zero", ruleId: rule.id, minutes: 1 }),
    ],
  });
  const instance = monitor(context);
  const commands = [];
  instance.bot.chat = command => commands.push(command);
  instance.bot.emit("message", "orex2");
  assert.deepEqual(commands, ["/demo chat", "/demo first", "/demo second"]);
  commands.length = 0;
  context.mock.timers.tick(30000);
  instance.resetMonitorStats();
  context.mock.timers.tick(30000);
  assert.deepEqual(commands, []);
  context.mock.timers.tick(30000);
  assert.deepEqual(commands, ["/demo idle"]);
  store.saveRulePack(simple);
  instance.reloadRulePacks();
  instance.bot.emit("message", "orex3");
  context.mock.timers.tick(120000);
  assert.deepEqual(commands, ["/demo idle"]);
});

test("周期保存只允许一份在途快照，期间新增命中、false 和拒绝均保留待写状态", async (context) => {
  const { queued, sync } = captureWrites();
  const instance = monitor(context);
  const tick = () => context.mock.timers.tick(30000);
  instance.bot.emit("message", "orex2");
  tick();
  instance.bot.emit("message", "orex4");
  tick();
  assert.equal(queued.length, 1);
  assert.equal(queued[0].data.monitorStats.items.total, 2);
  queued[0].resolve(true);
  await Promise.resolve();
  tick();
  assert.equal(queued[1].data.monitorStats.items.total, 6);
  queued[1].resolve(false);
  await Promise.resolve();
  tick();
  queued[2].reject(new Error("disk unavailable"));
  await Promise.resolve();
  tick();
  assert.equal(queued[3].data.monitorStats.items.total, 6);
  queued[3].resolve(true);
  await Promise.resolve();
  tick();
  instance.reloadRulePacks();
  instance.cleanupHooks[0]();
  assert.equal(queued.length, 4);
  assert.equal(sync.length, 0);
});

test("手动保存同步可见，旧队列完成不能清除新命中，失败后可重试", async (context) => {
  const { queued, sync } = captureWrites();
  const instance = makeInstance();
  const runtime = createRulePackRuntime(instance);
  context.after(() => runtime.close());
  const hit = () => runtime.onMessage(null, "escape", Date.now());
  hit();
  context.mock.timers.tick(30000);
  hit();
  runtime.save();
  assert.equal(sync[0].bucketStates.items.escapes, 2);
  hit();
  queued[0].resolve(true);
  await Promise.resolve();
  const save = storageModule.exports.saveRulePackStats;
  storageModule.exports.saveRulePackStats = () => false;
  runtime.save();
  storageModule.exports.saveRulePackStats = () => { throw new Error("write failed"); };
  runtime.save();
  storageModule.exports.saveRulePackStats = save;
  runtime.save();
  runtime.save();
  runtime.close();
  assert.equal(sync.length, 2);
  assert.equal(sync[1].bucketStates.items.escapes, 3);
  assert.deepEqual(runtime.reload(), { activePacks: [], packRules: [] });
});

test("重置同步清除旧快照且只推送一次，清理保留扩展生命周期并幂等", async (context) => {
  const { queued, sync } = captureWrites();
  const calls = [];
  context.mock.method(adapters, "getServerAdapter", () => ({
    createMonitor: (_instance, callbacks) => ({
      reset() { calls.push("reset"); callbacks.pushStats(); },
      save() { calls.push("save"); },
      close() { calls.push("close"); },
    }),
  }));
  const instance = monitor(context);
  instance.bot.emit("message", "orex3");
  context.mock.timers.tick(30000);
  instance.bot.emit("message", "orex7");
  const before = instance.io.events.length;
  assert.equal(instance.resetMonitorStats().stats.items.count, 0);
  assert.equal(sync.length, 1);
  assert.deepEqual(sync[0].monitorStats, {});
  assert.deepEqual(sync[0].bucketStates, {});
  queued[0].resolve(false);
  await Promise.resolve();
  context.mock.timers.tick(30000);
  assert.equal(instance.io.events.length, before + 1);
  assert.equal(queued.length, 1);
  instance.bot.emit("message", "orex4");
  instance.cleanupHooks[0]();
  instance.cleanupHooks[0]();
  context.mock.timers.tick(30000);
  assert.equal(sync.length, 2);
  assert.equal(sync[1].monitorStats.items.total, 4);
  assert.equal(instance.bot.listenerCount("message"), 0);
  assert.deepEqual(calls, ["reset", "save", "save", "close"]);
});

test("关闭失败后同实例重连保留未落盘统计，成功后不再写入", (context) => {
  const { sync } = captureWrites();
  const save = storageModule.exports.saveRulePackStats;
  const instance = monitor(context);
  instance.bot.emit("message", "orex7");
  storageModule.exports.saveRulePackStats = () => false;
  instance.cleanupHooks[0]();
  assert.equal(instance.retryRulePackSave(), false);
  storageModule.exports.saveRulePackStats = save;
  installMonitor(instance);
  assert.equal(instance.retryRulePackSave, undefined);
  instance.cleanupHooks[1]();
  installMonitor(instance);
  instance.cleanupHooks[2]();
  assert.equal(sync.length, 1);
  assert.equal(sync[0].monitorStats.items.total, 7);
});

test("规则重载清理失效桶、近期记录和已移除规则，保留有效手动统计", (context) => {
  const { sync } = captureWrites();
  const manual = { ...rule, id: "manual", pattern: "keep(\\d+)", valueGroup: 1, persist: false };
  const instance = monitor(context, [manual]);
  instance.bot.emit("message", "orex7 keep2");
  store.saveRulePack({ ...pack, classify: { ...pack.classify, buckets: [{ key: "new", label: "新" }] } });
  const stats = instance.reloadRulePacks().stats.items;
  assert.equal(stats.total, 7);
  assert.equal(stats.packBuckets.recentItems, 0);
  assert.deepEqual(stats.packBuckets.buckets.map((bucket) => bucket.key), ["new", "other"]);
  instance.cleanupHooks[0]();
  assert.equal(sync.length, 1);
  installMonitor(instance);
  instance.config.settings.disabledRulePackIds = [pack.id];
  instance.reloadRulePacks();
  assert.deepEqual(Object.keys(instance._rulePackBucketStates), []);
  assert.deepEqual(Object.keys(instance._monitorStats), ["manual"]);
  assert.equal(instance.getMonitor().stats.manual.total, 2);
  assert.equal(sync.length, 1);
  instance.config.settings.disabledRulePackIds = [];
  assert.equal(instance.reloadRulePacks().stats.items.total, 7);
  instance.cleanupHooks[1]();
  assert.equal(sync.length, 1);
});

test("文件规则包暂时无法解析时暂停匹配，恢复后保留累计统计及分桶", (context) => {
  store.deleteRulePack(pack.id);
  const dir = path.join(process.env.MCBOT_DATA_DIR, "rule-packs");
  fs.mkdirSync(dir);
  const file = path.join(dir, "demo.json");
  fs.writeFileSync(file, JSON.stringify(pack));
  store.reloadRulePacks();
  const instance = monitor(context);
  instance.bot.emit("message", "orex42");
  fs.writeFileSync(file, "{");
  store.reloadRulePacks();
  assert.equal(instance.reloadRulePacks().stats.items, undefined);
  instance.bot.emit("message", "orex1");
  assert.equal(storage.loadRulePackStats("bot").monitorStats.items.total, 42);
  fs.writeFileSync(file, JSON.stringify(pack));
  store.reloadRulePacks();
  const stats = instance.reloadRulePacks().stats.items;
  assert.equal(stats.total, 42);
  assert.equal(stats.packBuckets.totalValue, 84);
  fs.unlinkSync(file);
  store.reloadRulePacks();
  instance.reloadRulePacks();
  assert.deepEqual(storage.loadRulePackStats("bot").monitorStats, {});
});

test("UI 规则库读取失败时不覆盖原库，其他规则写盘和重启后仍能恢复历史", (context) => {
  const first = monitor(context);
  first.bot.emit("message", "orex42");
  first.cleanupHooks[0]();
  const file = path.join(process.env.MCBOT_DATA_DIR, "rule_packs.json");
  const read = fs.readFileSync;
  const failure = context.mock.method(fs, "readFileSync", (target, ...args) => {
    if (target === file) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return read(target, ...args);
  });
  store.reloadRulePacks();
  assert.throws(() => store.saveRulePack({ ...pack, id: "other" }), /读取失败/);
  const manual = { ...rule, id: "manual", pattern: "keep(\\d+)", valueGroup: 1 };
  const second = monitor(context, [manual]);
  second.bot.emit("message", "keep3");
  second.cleanupHooks[0]();
  failure.mock.restore();
  store.reloadRulePacks();
  const restored = monitor(context, [manual]).getMonitor().stats;
  assert.equal(restored.items.total, 42);
  assert.equal(restored.manual.total, 3);
});

test("临时解绑持久化规则保留历史，其他规则继续写入并在重启后恢复", async (context) => {
  const manual = { ...rule, id: "manual", pattern: "keep(\\d+)", valueGroup: 1 };
  const instance = monitor(context, [manual]);
  instance.bot.emit("message", "orex7 keep2");
  instance.config.settings.rulePackIds = [];
  instance.reloadRulePacks();
  instance.bot.emit("message", "orex8 keep3");
  instance.cleanupHooks[0]();
  const restored = makeInstance([manual]);
  restored.config.settings.rulePackIds = [];
  installMonitor(restored);
  context.after(() => restored.cleanupHooks[0]());
  assert.equal(restored.getMonitor().stats.items, undefined);
  restored.bot.emit("message", "keep4");
  context.mock.timers.tick(30000);
  await storage.drainSnapshots();
  const state = storage.loadRulePackStats("bot");
  assert.equal(state.monitorStats.items.total, 7);
  assert.equal(state.monitorStats.manual.total, 9);
  restored.config.settings.rulePackIds = [pack.id];
  assert.equal(restored.reloadRulePacks().stats.items.total, 7);
  restored.config.settings.disabledRulePackIds = [pack.id];
  restored.reloadRulePacks();
  restored.resetMonitorStats();
  restored.config.settings.disabledRulePackIds = [];
  assert.equal(restored.reloadRulePacks().stats.items.total, 0);
});

test("删除在途快照中的规则后，残留分类不再累计，重载不重复写入", async (context) => {
  const { queued, sync } = captureWrites();
  const manual = { ...rule, id: "manual", pattern: "keep(\\d+)", valueGroup: 1 };
  const instance = monitor(context, [manual]);
  instance.bot.emit("message", "orex7 keep2");
  context.mock.timers.tick(30000);
  store.saveRulePack({ ...pack, monitorRules: [] });
  instance.reloadRulePacks();
  instance.bot.emit("message", "escape");
  assert.deepEqual(Object.keys(instance._rulePackBucketStates), []);
  assert.deepEqual(Object.keys(instance._monitorStats), ["manual"]);
  queued[0].resolve(true);
  await Promise.resolve();
  context.mock.timers.tick(30000);
  assert.deepEqual(Object.keys(queued[1].data.monitorStats), ["manual"]);
  assert.deepEqual(queued[1].data.bucketStates, {});
  instance.reloadRulePacks();
  queued[1].resolve(true);
  await Promise.resolve();
  context.mock.timers.tick(30000);
  instance.cleanupHooks[0]();
  assert.equal(queued.length, 2);
  assert.equal(sync.length, 0);
});

test("最后一条规则移除时同步覆盖在途快照，失败后仍可重试清空", async (context) => {
  const { queued, sync } = captureWrites();
  const instance = monitor(context);
  instance.bot.emit("message", "orex1");
  context.mock.timers.tick(30000);
  storageModule.exports.saveRulePackStats = () => false;
  store.saveRulePack({ ...pack, monitorRules: [] });
  instance.reloadRulePacks();
  queued[0].resolve(true);
  await Promise.resolve();
  context.mock.timers.tick(30000);
  assert.deepEqual(queued[1].data.monitorStats, {});
  assert.deepEqual(queued[1].data.bucketStates, {});
  queued[1].resolve(true);
  await Promise.resolve();
  context.mock.timers.tick(30000);
  instance.cleanupHooks[0]();
  assert.equal(queued.length, 2);
  assert.equal(sync.length, 0);
});

test("手动配置保存失败时仍按原规则累计", (context) => {
  const instance = monitor(context, [{ ...rule, id: "manual", persist: false }]);
  const previous = instance.config.settings;
  const previousRules = previous.monitorRules;
  instance.bot.emit("message", "orex3");
  instance.saveConfig = () => { throw new Error("config failed"); };
  assert.throws(() => instance.setMonitorRules([]), /config failed/);
  assert.equal(instance.config.settings, previous);
  assert.equal(previous.monitorRules, previousRules);
  instance.bot.emit("message", "orex5");
  assert.equal(instance.getMonitor().stats.manual.total, 8);
});

test("存储显式返回 false 时不发布规则包改动", () => {
  const previous = store.getRulePack(pack.id);
  storageModule.exports.saveRulePacks = () => false;
  assert.throws(() => store.saveRulePack({ ...pack, name: "Changed" }), /保存失败/);
  assert.throws(() => store.deleteRulePack(pack.id), /保存失败/);
  assert.equal(store.getRulePack(pack.id), previous);
  assert.equal(store.resolveRulePacksForBot(makeInstance().config)[0], previous);
});

test("近期窗口按时间和容量淘汰，v1 顺序数组重载后保持估值和边界", (context) => {
  const { sync } = captureWrites();
  const now = Date.now();
  const instance = makeInstance();
  const runtime = createRulePackRuntime(instance);
  context.after(() => runtime.close());
  for (let count = 1; count <= 2002; count++) {
    runtime.onRuleMatch(rule, { key: "ore", val: count }, now);
  }
  const payload = { items: {} };
  runtime.enrich(payload, now);
  const expected = (3 + 2002) * 1000;
  assert.equal(payload.items.packBuckets.recentItems, expected);
  runtime.close();
  assert.equal(sync[0].version, 1);
  const records = sync[0].bucketStates.items.recent;
  assert.equal(records.length, 2000);
  assert.equal(records[0].count, 3);
  assert.equal(records.at(-1).count, 2002);
  records.unshift({ at: now, count: 1, item: "ore" });
  records.push(null, { at: now, count: "bad", item: "ore" }, { at: now - 600000, count: 5, item: "ore" });
  storageModule.exports.loadRulePackStats = () => sync[0];
  const restored = createRulePackRuntime(makeInstance());
  context.after(() => restored.close());
  restored.enrich(payload, now + 599999);
  assert.equal(payload.items.packBuckets.recentItems, expected);
  assert.equal(payload.items.packBuckets.recentValuePerHour, (expected * 2 / (599999 / 60000)) * 60);
  restored.enrich(payload, now + 600000);
  assert.equal(payload.items.packBuckets.recentItems, 0);
  assert.equal(payload.items.packBuckets.recentValuePerHour, undefined);
  restored.close();
  assert.equal(sync.length, 1);
});

test("真实存储队列与同步关闭竞争时，关停排空后仍是最新快照", async (context) => {
  const instance = monitor(context);
  instance.bot.emit("message", "orex1");
  context.mock.timers.tick(30000);
  assert.equal(storage.loadRulePackStats("bot"), null);
  await storage.drainSnapshots();
  assert.equal(storage.loadRulePackStats("bot").monitorStats.items.total, 1);
  instance.bot.emit("message", "orex2");
  context.mock.timers.tick(30000);
  instance.bot.emit("message", "orex3");
  instance.cleanupHooks[0]();
  assert.equal(storage.loadRulePackStats("bot").monitorStats.items.total, 6);
  await storage.drainSnapshots();
  assert.equal(storage.loadRulePackStats("bot").monitorStats.items.total, 6);
  const restored = monitor(context);
  assert.equal(restored.getMonitor().stats.items.packBuckets.recentItems, 6);
});
