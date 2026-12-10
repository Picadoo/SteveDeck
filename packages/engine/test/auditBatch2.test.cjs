"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { acceptsGzip, createHttpCompressMiddleware } = require("../dist/net/httpCompress");
const { computeChunkPruneLimit } = require("../src/utils/perfPolicy");
const BotInstance = require("../src/BotInstance");
const installWindowGui = require("../src/modules/window_gui");
const rawMove = require("../src/instance/rawMove");
const rulePackStore = require("../src/rulePacks/store");
const { createRulePackRuntime } = require("../src/rulePacks/runtime");

test("P2-38 acceptsGzip 与 httpCompress Vary：尊重 q=0 且统一响应头 Vary", async () => {
  assert.equal(acceptsGzip("gzip"), true);
  assert.equal(acceptsGzip("deflate, gzip;q=0.5"), true);
  assert.equal(acceptsGzip("gzip;q=0, identity;q=1"), false);
  assert.equal(acceptsGzip("*, gzip;q=0"), false);
  assert.equal(acceptsGzip("*;q=0"), false);
  assert.equal(acceptsGzip("*"), true);
  assert.equal(acceptsGzip(""), false);

  const mw = createHttpCompressMiddleware();
  const runReq = (acceptEncoding, bodyStr) =>
    new Promise((resolve) => {
      const headers = new Map();
      const chunks = [];
      const req = { method: "GET", path: "/api/test", headers: { "accept-encoding": acceptEncoding } };
      const res = new EventEmitter();
      res.statusCode = 200;
      res.headersSent = false;
      res.destroyed = false;
      res.writableEnded = false;
      res.setHeader = (k, v) => headers.set(String(k).toLowerCase(), String(v));
      res.getHeader = (k) => headers.get(String(k).toLowerCase());
      res.removeHeader = (k) => headers.delete(String(k).toLowerCase());
      res.setHeader("Content-Type", "application/json");
      res.write = (c) => {
        if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        return true;
      };
      res.end = (c, cb) => {
        if (typeof c === "function") {
          cb = c;
          c = undefined;
        }
        if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        res.writableEnded = true;
        if (typeof cb === "function") cb();
        resolve({ headers, body: Buffer.concat(chunks) });
        return res;
      };
      mw(req, res, () => {
        res.end(bodyStr);
      });
    });

  const payload = JSON.stringify({ data: "x".repeat(2048) });
  const rejected = await runReq("gzip;q=0, identity;q=1", payload);
  assert.equal(rejected.headers.get("content-encoding"), undefined);
  assert.match(rejected.headers.get("vary") || "", /accept-encoding/i);
  assert.equal(rejected.body.toString("utf8"), payload);

  const accepted = await runReq("gzip", payload);
  assert.equal(accepted.headers.get("content-encoding"), "gzip");
  assert.match(accepted.headers.get("vary") || "", /accept-encoding/i);
  assert.ok(accepted.body.length < payload.length);
});

test("P2-36 / P2-37 规则包 rev 随内容变更刷新，且 runtime.reload() 与 reset() 清理陈旧状态", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "stevedeck-rp-"));
  const prevDir = process.env.MCBOT_DATA_DIR;
  process.env.MCBOT_DATA_DIR = tmpDir;
  try {
    rulePackStore.reloadRulePacks();
    const s1 = rulePackStore.saveRulePack({
      id: "pack-update",
      name: "Test Pack",
      reactions: [
        {
          id: "r1",
          label: "Reaction 1",
          enabled: true,
          cooldownSec: 120,
          trigger: { type: "chat_regex", pattern: "hello-v1" },
          action: { type: "notify", message: "hit1" },
        },
      ],
    });
    assert.ok(s1.rev);
    const logs = [];
    const bot = new EventEmitter();
    bot.entity = { position: { x: 0, y: 64, z: 0 } };
    const inst = {
      bot,
      config: { id: "b1", username: "Tester", host: "play.example.com", settings: { rulePackIds: ["pack-update"] } },
      uiLog: (m) => logs.push(m),
      _monitorRules: [],
      _monitorStats: Object.create(null),
    };
    const rt = createRulePackRuntime(inst);
    try {
      // 触发一次 r1，进入 120s 冷却
      rt.onMessage(null, "hello-v1", Date.now());
      assert.equal(logs.filter((m) => m.includes("hit1")).length, 1);
      rt.onMessage(null, "hello-v1", Date.now());
      assert.equal(logs.filter((m) => m.includes("hit1")).length, 1);

      // 热更新修改同一反应（改触发词与消息）→ rev 变化且冷却被清空
      const s2 = rulePackStore.saveRulePack({
        id: "pack-update",
        name: "Test Pack",
        reactions: [
          {
            id: "r1",
            label: "Reaction 1",
            enabled: true,
            cooldownSec: 120,
            trigger: { type: "chat_regex", pattern: "hello-v2" },
            action: { type: "notify", message: "hit2" },
          },
        ],
      });
      assert.notEqual(s2.rev, s1.rev);
      rt.reload();
      rt.onMessage(null, "hello-v2", Date.now());
      assert.equal(logs.filter((m) => m.includes("hit2")).length, 1);

      // 再触发一次被冷却挡住；reset() 后冷却也应清零
      rt.onMessage(null, "hello-v2", Date.now());
      assert.equal(logs.filter((m) => m.includes("hit2")).length, 1);
      rt.reset();
      rt.onMessage(null, "hello-v2", Date.now());
      assert.equal(logs.filter((m) => m.includes("hit2")).length, 2);
    } finally {
      rt.close();
    }
  } finally {
    if (prevDir === undefined) delete process.env.MCBOT_DATA_DIR;
    else process.env.MCBOT_DATA_DIR = prevDir;
    rulePackStore.reloadRulePacks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("P2-35 computeChunkPruneLimit 与 BotInstance.syncClientViewDistance 保持 3D 超远视距同步", () => {
  const res = computeChunkPruneLimit({
    _viewDistanceRadius: 4,
    _viewerActive: true,
    _viewerDistance: 7,
  });
  assert.equal(res.targetViewDistance, 4);
  assert.equal(res.limit, 9);

  const sentSettings = [];
  const fakeInst = {
    _viewDistanceRadius: 4,
    _configuredViewDistance: "normal",
    _chunkRetentionShrunk: false,
    _viewerActive: true,
    _viewerDistance: 7,
    _appliedViewDistance: 4,
    bot: {
      settings: {},
      _client: { write() {} },
      setSettings(s) {
        sentSettings.push(s);
      },
    },
    applyClientViewDistance: BotInstance.prototype.applyClientViewDistance,
    syncClientViewDistance: BotInstance.prototype.syncClientViewDistance,
    restoreChunkRetention: BotInstance.prototype.restoreChunkRetention,
  };
  fakeInst.restoreChunkRetention(7);
  assert.deepEqual(sentSettings[0], { viewDistance: 7 });

  // Viewer 关闭后回退到基础配置视距
  fakeInst._viewerActive = false;
  fakeInst._viewerDistance = 0;
  fakeInst.syncClientViewDistance();
  assert.deepEqual(sentSettings[1], { viewDistance: "normal" });
});

test("P2-28 运行中脚本不再把手动开窗错判为自动窗口，且已开手动窗口刷新槽位不被降级", async () => {
  const win = Object.assign(new EventEmitter(), {
    id: 10,
    type: "minecraft:chest",
    title: "ManualChest",
    slots: Array(54).fill(null),
    inventoryStart: 27,
  });
  const bot = Object.assign(new EventEmitter(), {
    _client: new EventEmitter(),
    registry: { items: {}, blocksByName: {} },
    username: "Player1",
    inventory: {},
    currentWindow: win,
    clickWindow: async () => {},
  });
  const events = [];
  const io = { to: () => io, emit: (ev, data) => events.push({ ev, data }) };
  const fakeInst = {
    bot,
    config: { ownerId: "o1" },
    io,
    _room: "r1",
    hasWatchers: () => true,
    cleanupHooks: [],
    _runningScript: { name: "挂机脚本" },
    markAutoGuiIntent: BotInstance.prototype.markAutoGuiIntent,
    clearAutoGuiIntent: BotInstance.prototype.clearAutoGuiIntent,
    markManualGuiIntent: BotInstance.prototype.markManualGuiIntent,
    getAutoGuiSource: BotInstance.prototype.getAutoGuiSource,
    withAutoGui: BotInstance.prototype.withAutoGui,
  };
  installWindowGui(fakeInst);

  try {
    // 1. 脚本在运行中（例如 delay 等待），用户手动开箱子 → automated 必须为 false
    fakeInst.markManualGuiIntent();
    bot.emit("windowOpen", win);
    let openEv = events.filter((e) => e.ev === "window_open").pop();
    assert.equal(openEv.data.window.automated, false);
    assert.equal(openEv.data.window.automatedBy, null);

    // 2. 手动窗口仍开着时脚本进入自动 GUI 动作并触发布局更新 → 原手动窗口归属不得翻转
    fakeInst.markAutoGuiIntent("脚本：挂机脚本", 3000);
    win.emit("updateSlot", 0);
    await new Promise((r) => setTimeout(r, 150));
    const updEv = events.filter((e) => e.ev === "window_update").pop();
    assert.equal(updEv.data.window.automated, false);
    assert.equal(updEv.data.window.automatedBy, null);
    bot.emit("windowClose");

    // 3. 脚本主动触发 GUI 动作期间打开的新窗口 → 正确归属为脚本
    await fakeInst.withAutoGui("脚本：挂机脚本", async () => {
      const win2 = Object.assign(new EventEmitter(), {
        id: 11,
        type: "minecraft:chest",
        title: "ScriptChest",
        slots: Array(54).fill(null),
        inventoryStart: 27,
      });
      bot.currentWindow = win2;
      bot.emit("windowOpen", win2);
      openEv = events.filter((e) => e.ev === "window_open").pop();
      assert.equal(openEv.data.window.automated, true);
      assert.equal(openEv.data.window.automatedBy, "脚本：挂机脚本");
    });
  } finally {
    for (const fn of fakeInst.cleanupHooks) fn();
  }
});

test("P1-17 rawMove 全松键空闲 30 拍自动停包，防止控制端掉线后持续发移动包", () => {
  const inst = {
    bot: {
      entity: {
        position: { x: 0, y: 64, z: 0, offset: () => ({ x: 0, y: 64, z: 0 }) },
        yaw: 0,
        onGround: true,
      },
      physicsEnabled: true,
      blockAt: () => null,
      _client: { write() {} },
    },
    config: { username: "rawTester" },
    timers: [],
    uiLog() {},
    ...rawMove.mixin,
  };
  try {
    inst.setRawControl({ forward: true });
    assert.ok(inst._rawTimer);
    inst.setRawControl({ forward: false });
    for (let i = 0; i < 29; i++) inst._rawTick();
    assert.ok(inst._rawTimer);
    inst._rawTick();
    assert.equal(inst._rawTimer, null);
  } finally {
    inst.stopRawMove();
  }
});
