const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const temp = fs.realpathSync(os.tmpdir());
const dir = fs.mkdtempSync(path.join(temp, "stevedeck-snapshots-"));
process.env.MCBOT_DATA_DIR = dir;
const storage = require("../dist/storage.js");
const { DailyOnlineTracker } = require("../dist/utils/dailyOnline.js");
const { SessionLogTracker } = require("../dist/utils/sessionLog.js");

test.after(async () => {
  await storage.drainSnapshots();
  if (fs.realpathSync(dir) === dir && path.dirname(dir) === temp) fs.rmSync(dir, { recursive: true });
});

test("快照按文件串行合并，传入数据在排队时冻结，最后一次修改可见", async (context) => {
  const write = fs.promises.writeFile;
  let writes = 0;
  let active = 0;
  let peak = 0;
  context.mock.method(fs.promises, "writeFile", async (...args) => {
    writes++;
    peak = Math.max(++active, peak);
    try { return await write(...args); } finally { active--; }
  });
  const state = { count: 0 };
  const results = [];
  for (let count = 0; count < 100; count++) {
    state.count = count;
    results.push(storage.queueRulePackStats("fixture", state));
  }
  state.count = 777;
  assert.equal(await storage.drainSnapshots(), true);
  assert.ok((await Promise.all(results)).every(Boolean));
  assert.equal(writes, 2);
  assert.equal(peak, 1);
  assert.deepEqual(storage.loadRulePackStats("fixture"), { count: 99 });
});

test("日志只复用短且不可变的行，富文本、可变行和超限内容重新编码", async (context) => {
  const short = Object.freeze({ text: "短日志", time: "00:01" });
  const medium = Object.freeze({ text: "行".repeat(300), time: "00:02" });
  const long = Object.freeze({ text: "行".repeat(600), time: "00:03" });
  const mutable = { text: "旧", time: "00:04" };
  const rich = Object.freeze({ text: "富文本", time: "00:05", segments: [{ text: "蓝色" }] });
  const logs = { nextEid: 6, bots: { '组"一': [short, medium, long, mutable, rich] } };
  const stringify = context.mock.method(JSON, "stringify");
  assert.equal(await storage.queueBotLogs(logs), true);
  mutable.text = "新";
  rich.segments[0].text = "白色";
  logs.nextEid++;
  assert.equal(await storage.queueBotLogs(logs), true);
  const calls = stringify.mock.calls.map((call) => call.arguments[0]);
  stringify.mock.restore();
  const times = (line) => calls.filter((value) => value === line).length;
  assert.equal(times(short), 1);
  assert.equal(times(medium), process.env.MCBOT_LOW_MEMORY === "1" ? 2 : 1);
  assert.equal(times(long), 2);
  assert.equal(times(mutable), 2);
  assert.equal(times(rich), 2);
  assert.deepEqual(storage.loadBotLogs(), logs);
  const legacy = { bots: { demo: [null, "旧记录"] } };
  assert.equal(await storage.queueBotLogs(legacy), true);
  assert.deepEqual(storage.loadBotLogs(), legacy);
});

test("同步保存使旧的在途与等待快照失效", async (context) => {
  const rename = fs.promises.rename;
  let entered;
  let resume;
  const started = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { resume = resolve; });
  context.mock.method(fs.promises, "rename", async (...args) => {
    entered();
    await gate;
    return rename(...args);
  });
  const first = storage.queueBotLogs({ nextEid: 1, bots: {} });
  const next = storage.queueBotLogs({ nextEid: 2, bots: {} });
  await started;
  try {
    assert.equal(storage.saveBotLogs({ nextEid: 3, bots: {} }), true);
  } finally { resume(); }
  assert.deepEqual(await Promise.all([first, next]), [false, false]);
  assert.equal(storage.loadBotLogs().nextEid, 3);
  assert.equal(fs.readdirSync(dir).filter((name) => name.endsWith(".pending")).length, 0);
});

test("临时占用异步退避让出事件循环，写入失败后仍可恢复", async (context) => {
  const rename = fs.promises.rename;
  let attempts = 0;
  let progressed = false;
  context.mock.method(fs.promises, "rename", async (...args) => {
    attempts++;
    if (attempts <= 2) {
      if (attempts === 1) setImmediate(() => { progressed = true; });
      throw Object.assign(new Error("locked"), { code: attempts === 1 ? "EBUSY" : "EPERM" });
    }
    assert.ok(progressed);
    return rename(...args);
  });
  assert.equal(await storage.queueRulePackStats("retry", { count: 1 }), true);
  assert.equal(attempts, 3);
  const log = context.mock.method(console, "error", () => {});
  context.mock.method(fs.promises, "writeFile", async () => {
    throw Object.assign(new Error("full"), { code: "ENOSPC" });
  }, { times: 1 });
  assert.equal(await storage.queueRulePackStats("retry", { count: 2 }), false);
  assert.equal(log.mock.callCount(), 1);
  assert.equal(storage.loadRulePackStats("retry").count, 1);
  assert.equal(await storage.queueRulePackStats("retry", { count: 3 }), true);
  assert.equal(storage.loadRulePackStats("retry").count, 3);
});

test("同步配置与紧凑快照替换失败时保留原内容，清理临时文件", (context) => {
  storage.saveBots([{ id: "old" }]);
  storage.saveBotLogs({ nextEid: 11, bots: {} });
  context.mock.method(console, "error", () => {});
  context.mock.method(fs, "renameSync", () => { throw Error("disk error"); });
  assert.throws(() => storage.saveBots([{ id: "new" }]), /disk error/);
  assert.equal(storage.saveBotLogs({ nextEid: 12, bots: {} }), false);
  assert.deepEqual(storage.loadBots(), [{ id: "old" }]);
  assert.equal(storage.loadBotLogs().nextEid, 11);
  assert.ok(!fs.readdirSync(dir).some((file) => file.endsWith(".tmp")));
});

test("每日在线原子备份跳过损坏主文件，过期写入不能清除新修改", async () => {
  const file = path.join(dir, "daily_online.json");
  await storage.queueDailyOnline({ day: "2026-01-01", bots: { mock: 10 } });
  await storage.queueDailyOnline({ day: "2026-01-01", bots: { mock: 20 } });
  fs.writeFileSync(file, "{broken");
  assert.equal(await storage.queueDailyOnline({ day: "2026-01-01", bots: { mock: 30 } }), true);
  assert.equal(JSON.parse(fs.readFileSync(`${file}.bak`, "utf8")).bots.mock, 10);
  const daily = new DailyOnlineTracker({ now: () => 0 });
  const sessions = new SessionLogTracker({ now: () => 0 });
  daily.syncOne("mock", true, 0);
  daily.advanceAll(["mock"], 1000);
  sessions.recordOnline("mock", 0);
  const priorDaily = daily.revision;
  const priorSessions = sessions.revision;
  daily.syncOne("mock", false, 3000);
  sessions.recordOffline("mock", 3000, "stop");
  daily.markSaved(priorDaily);
  sessions.markSaved(priorSessions);
  assert.ok(daily.isDirty() && sessions.isDirty());
});
