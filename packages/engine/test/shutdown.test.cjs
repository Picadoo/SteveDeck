const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");

const temp = fs.realpathSync(os.tmpdir());
const dir = fs.mkdtempSync(path.join(temp, "stevedeck-shutdown-"));
process.env.MCBOT_DATA_DIR = dir;
const { botManager } = require("../dist/botManager.js");
const storage = require("../dist/storage.js");
const logger = require("../dist/utils/logger.js");
const io = { engine: { clientsCount: 0 }, emit() {} };

test.after(async () => {
  await logger.drain();
  if (path.dirname(dir) === temp && fs.realpathSync(dir) === dir) fs.rmSync(dir, { recursive: true });
});

test("关停先封住错峰启动，再收集最终会话、在线时长、历史日志与观察文件", async (context) => {
  const manager = new botManager.constructor();
  const now = Date.UTC(2026, 1, 1, 4, 0, 0);
  context.mock.method(Date, "now", () => now);
  const configs = ["online", "queued", "stopped"].map((id) => ({
    id, host: "127.0.0.1", username: id, settings: {},
  }));
  storage.saveBots(configs);
  manager.init(io);
  const instance = { bot: { entity: {} }, stop() {
    instance.bot = null;
    manager.handleSessionEvent("online", { type: "offline", reason: "stop", at: now });
    manager.makeBroadcaster("online").emit("log", { msg: "final", time: "12:00:00" });
    void storage.queueObservation(path.join(dir, "observation.json"), { closed: true });
  } };
  manager.bots.set("online", instance);
  manager.handleSessionEvent("online", { type: "online", at: now - 33000 });
  manager.startAll();
  manager.startAll();
  assert.equal(manager.pendingStarts.size, 2);
  manager.stop("stopped");
  assert.equal(manager.pendingStarts.size, 1);
  const stop = context.mock.method(instance, "stop");
  const shutdown = manager.shutdown();
  assert.equal(manager.shutdown(), shutdown);
  manager.startAll();
  assert.equal(await shutdown, true);
  assert.equal(stop.mock.callCount(), 1);
  assert.equal(manager.pendingStarts.size, 0);
  assert.equal(manager.sessionSaveTimer, null);
  assert.equal(manager.dailyOnlineTimer, null);
  assert.equal(manager.botLogsSaveTimer, null);
  assert.equal(manager.sessionLog.isDirty(), false);
  assert.equal(manager.dailyOnline.isDirty(), false);
  assert.equal(manager.botLogsDirty, false);
  assert.equal(storage.loadDailyOnline().bots.online, 33);
  assert.equal(storage.loadBotLogs().bots.online[0].text, "final");
  assert.equal(storage.loadSessionLogs().bots.online[0].reason, "restart");
  assert.equal(storage.loadSessionLogs().bots.online[0].durationSec, 33);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "observation.json"), "utf8")).closed, true);
});

test("单个 stop 异常不影响其他实例，关停结果反映失败", async (context) => {
  const manager = new botManager.constructor();
  manager.init(io);
  const stop = context.mock.fn();
  context.mock.method(logger, "error", () => {});
  manager.bots.set("first", { stop() { throw new Error("fixture"); } });
  manager.bots.set("second", { stop });
  assert.equal(await manager.shutdown(), false);
  assert.equal(stop.mock.callCount(), 1);
});

test("规则包关停保存失败会重试，永久故障不能报告成功", async (context) => {
  context.mock.method(logger, "error", () => {});
  for (const success of [true, false]) {
    const manager = new botManager.constructor();
    manager.init(io);
    const retryRulePackSave = context.mock.fn(() => success);
    manager.bots.set("sample", { config: { id: "sample" }, stop() {}, retryRulePackSave });
    assert.equal(await manager.shutdown(), success);
    assert.equal(retryRulePackSave.mock.callCount(), 1);
  }
});

test("异步写入期间的更新保留脏标记，最终落盘采用新状态", async () => {
  const manager = new botManager.constructor();
  manager.init(io);
  const chain = manager.makeBroadcaster("online");
  chain.emit("log", { msg: "first" });
  const stale = manager.writeBotLogs();
  chain.emit("log", { msg: "last" });
  await stale;
  assert.ok(manager.botLogsDirty);
  assert.equal(await manager.shutdown(), true);
  const lines = storage.loadBotLogs().bots.online;
  assert.equal(lines[lines.length - 1].text, "last");
});

test("CLI 在 SIGINT 与 SIGTERM 处理器中等待在途日志，重复信号不会重复关停", () => {
  for (const signal of ["SIGINT", "SIGTERM"]) {
    const data = path.join(dir, signal);
    const result = spawnSync(process.execPath, ["-e", `
      const net = require("node:net");
      const reserve = net.createServer();
      reserve.listen(0, "127.0.0.1", () => {
        process.env.PORT = String(reserve.address().port);
        reserve.close(() => {
          const logger = require(${JSON.stringify(require.resolve("../dist/utils/logger.js"))});
          const write = console.log;
          let triggered = false;
          console.log = (...args) => {
            if (triggered || !String(args[0]).includes("引擎已启动")) return;
            triggered = true;
            console.log = write;
            logger.info("before-stop");
            logger.flush();
            logger.info("last-line");
            process.emit(${JSON.stringify(signal)});
            process.emit(${JSON.stringify(signal)});
          };
          require(${JSON.stringify(require.resolve("../dist/bin/serve.js"))});
        });
      });
    `], {
      cwd: dir, windowsHide: true, timeout: 15000, encoding: "utf8",
      env: { ...process.env, ENGINE_HOST: "127.0.0.1", ENGINE_TOKEN: "fixture", LOG_LEVEL: "INFO",
        MCBOT_DATA_DIR: data, MCBOT_PARENT_PID: "", ENGINE_PRINT_TOKEN: "0" },
    });
    assert.equal(result.status, 0, result.error?.message);
    assert.equal(result.stderr.split("正在优雅关停").length, 2);
    const logDir = path.join(data, "logs");
    const logs = fs.readdirSync(logDir).sort().map((name) => fs.readFileSync(path.join(logDir, name), "utf8")).join("");
    assert.match(logs, /before-stop[\s\S]*last-line/);
  }
});

test("被动观察按上限回收计数，关停排空最后一份观察快照", async () => {
  const { EventEmitter } = require("node:events");
  const mount = require("../dist/modules/particle_observer.js");
  const bot = new EventEmitter();
  bot._client = new EventEmitter();
  const inst = { bot, cleanupHooks: [], config: { id: "fixture", settings: { particleObserve: true } } };
  mount(inst);
  for (let index = 0; index < 1100; index++) {
    bot._client.emit("world_particles", { particleId: index, x: 0, y: 0, z: 0 });
    bot._client.emit("custom_payload", { channel: `test-${index}` });
  }
  const file = inst.getParticleObservation().file;
  inst.cleanupHooks[0]();
  assert.ok(await storage.drainSnapshots());
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(state.samples.length, 200);
  assert.equal(Object.keys(state.channels).length, 257);
  assert.equal(Object.keys(state.counts).length, 1025);
  assert.equal(state.counts.other, 76);
  assert.equal(bot._client.listenerCount("custom_payload"), 0);
});
