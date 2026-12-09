/* 后台持续日志记录与重连回放单测（测编译产物 dist/）：
   验证无前端页面连接（clientsCount = 0 / hasWatchers = false）时，引擎仍持续记录断线/重连/错误/聊天日志、
   持久化到 bot_logs.json 并在重启后恢复单调 eid，且前端连接时立即通过 bots:logs 回放完整历史。 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { ServerEvents } = require("@mcbot/protocol");
const { botManager } = require("../dist/botManager.js");
const { registerHandlers } = require("../dist/api/handlers.js");
const BotInstance = require("../dist/BotInstance.js");

class MockSocket extends EventEmitter {
  constructor() {
    super();
    this.emitted = [];
  }
  emit(event, payload) {
    this.emitted.push({ event, payload });
    return super.emit(event, payload);
  }
}

function makeFakeIo(clientsCount = 0) {
  const broadcasts = [];
  return {
    broadcasts,
    engine: { clientsCount },
    emit(event, payload) {
      broadcasts.push({ event, payload });
    },
  };
}

test("botManager：无 UI 客户端连接时仍持续记录结构化日志、落盘恢复并在打开页面时回放", () => {
  const prevDataDir = process.env.MCBOT_DATA_DIR;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "stevedeck-botlogs-"));
  process.env.MCBOT_DATA_DIR = tmpDir;

  try {
    const botCfg = {
      id: "bot-bg-1",
      username: "BgAfkBot",
      host: "127.0.0.1",
      port: 25565,
      version: "1.20.1",
      auth: "offline",
      settings: { combat: false, fishing: false, reconnectDelay: 5, schedules: [] },
    };
    fs.writeFileSync(path.join(tmpDir, "bots.json"), JSON.stringify([botCfg]), "utf8");

    const fakeIo = makeFakeIo(0);
    botManager.init(fakeIo);

    // 0 个前端客户端：makeBroadcaster 不向 socket.io 广播，但必须记入后台 logHistory
    const chain = botManager.makeBroadcaster(botCfg.id);
    chain.emit("log", { user: botCfg.username, msg: "正在连接 127.0.0.1:25565…", time: "10:00:00", important: true });
    chain.emit("log", { user: botCfg.username, msg: "Welcome to server", time: "10:00:01", chat: true });
    chain.emit("bot_error", { user: botCfg.username, error: "已关闭自动重连" });

    assert.equal(fakeIo.broadcasts.length, 0, "无前端连接时不向 io.emit 广播");

    const snap1 = botManager.getLogHistorySnapshot();
    assert.ok(Array.isArray(snap1[botCfg.id]), "应为后台 bot 保留历史日志");
    assert.equal(snap1[botCfg.id].length, 3);
    assert.deepEqual(
      snap1[botCfg.id].map((l) => [l.eid, l.level, l.text]),
      [
        [1, "info", "正在连接 127.0.0.1:25565…"],
        [2, "chat", "Welcome to server"],
        [3, "error", "已关闭自动重连"],
      ],
    );

    // 落盘后重建 botManager.init，确认重启后不丢历史且 eid 继续单调递增
    botManager.flushBotLogs();
    const persistedPath = path.join(tmpDir, "bot_logs.json");
    assert.ok(fs.existsSync(persistedPath), "flushBotLogs 应写入 bot_logs.json");
    const persisted = JSON.parse(fs.readFileSync(persistedPath, "utf8"));
    assert.equal(persisted.nextEid, 4);
    assert.equal(persisted.bots[botCfg.id].length, 3);

    botManager.init(fakeIo);
    botManager.makeBroadcaster(botCfg.id).emit("log", {
      user: botCfg.username,
      msg: "将在 5.0 秒后重连（第 1 次）",
      time: "10:05:00",
      level: "warn",
      important: true,
    });

    const snap2 = botManager.getLogHistorySnapshot();
    assert.equal(snap2[botCfg.id].length, 4);
    assert.equal(snap2[botCfg.id][3].eid, 4, "重启恢复后 eid 应从 4 延续");
    assert.equal(snap2[botCfg.id][3].level, "warn");

    // 模拟用户打开 UI 页面连接上来：registerHandlers 应立刻回放 bots:logs
    fakeIo.engine.clientsCount = 1;
    const clientSocket = new MockSocket();
    registerHandlers(fakeIo, clientSocket);

    const historyEvt = clientSocket.emitted.find((e) => e.event === ServerEvents.BOT_LOGS_HISTORY);
    assert.ok(historyEvt, "客户端连接时必须发送 bots:logs 历史回放事件");
    assert.equal(historyEvt.payload.logs[botCfg.id].length, 4);
    assert.equal(historyEvt.payload.logs[botCfg.id][3].text, "将在 5.0 秒后重连（第 1 次）");
  } finally {
    if (prevDataDir === undefined) delete process.env.MCBOT_DATA_DIR;
    else process.env.MCBOT_DATA_DIR = prevDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("BotInstance：无 UI 客户端连接（hasWatchers=false）时断线与重连仍写入引擎后台日志", () => {
  const prevDataDir = process.env.MCBOT_DATA_DIR;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "stevedeck-botinst-logs-"));
  process.env.MCBOT_DATA_DIR = tmpDir;

  try {
    const botCfg = {
      id: "bot-bg-2",
      username: "BgReconnectBot",
      host: "127.0.0.1",
      port: 25565,
      version: "1.20.1",
      auth: "offline",
      settings: { combat: false, fishing: false, reconnectDelay: 5, schedules: [] },
    };
    fs.writeFileSync(path.join(tmpDir, "bots.json"), JSON.stringify([botCfg]), "utf8");

    const fakeIo = makeFakeIo(0);
    botManager.init(fakeIo);

    const bot = new EventEmitter();
    bot._client = new EventEmitter();
    bot.quit = () => {};

    const inst = Object.create(BotInstance.prototype);
    inst.config = { id: botCfg.id, username: botCfg.username, host: botCfg.host, ownerId: "u1", settings: { autoReconnect: true, reconnectDelay: 5 } };
    inst._room = "user:u1";
    inst.io = botManager.makeBroadcaster(botCfg.id);
    inst.bot = bot;
    inst.timers = [];
    inst.cleanupHooks = [];
    inst._epoch = 1;
    inst._hasSpawned = true;
    inst.destroyed = false;
    inst.isExplicitlyQuitting = false;
    inst.reconnectAttempts = 0;
    inst.maxReconnectAttempts = 0;
    inst.reconnectBackoff = 1;
    inst.reconnectTimer = null;
    inst.init = () => {};

    assert.equal(inst.hasWatchers(), false, "前置条件：当前无前端连接");

    inst.setupEvents();
    bot.emit("end");
    assert.ok(inst.reconnectTimer, "断线后应已调度重连定时器");

    inst.onNetworkChanged(10);
    if (inst.reconnectTimer) {
      clearTimeout(inst.reconnectTimer);
      inst.reconnectTimer = null;
    }

    const logs = botManager.getLogHistorySnapshot()[botCfg.id] || [];
    const texts = logs.map((l) => l.text);
    assert.ok(texts.some((t) => t.includes("与服务器连接已断开")), "应记录后台断线日志");
    assert.ok(texts.some((t) => t.includes("后重连（第 1 次）")), "应记录后台重连倒计时日志");
    assert.ok(texts.some((t) => t.includes("检测到网络变化，立即尝试重连")), "应记录网络恢复触发的立即重连日志");
    assert.equal(fakeIo.broadcasts.length, 0, "无人观看时仍保持零 Socket.IO 广播消耗");
  } finally {
    botManager.flushBotLogs();
    if (prevDataDir === undefined) delete process.env.MCBOT_DATA_DIR;
    else process.env.MCBOT_DATA_DIR = prevDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
