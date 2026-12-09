/* 通用 JSON 服务器规则包单测：
   覆盖 Schema 校验（ReDoS/危险指令/原型键拦截）、host 通配符、目录热扫描、
   message_monitor 集成（持久化/多桶分类/单价估值/reactions/quickActions）及 DragonCore/VexView 规则包配置。 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const test = require("node:test");
const assert = require("node:assert/strict");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "stevedeck-rulepacks-"));
process.env.MCBOT_DATA_DIR = tmpDir;

const { validateRulePack, matchRulePackHost } = require("../src/rulePacks/schema.js");
const store = require("../src/rulePacks/store.js");
const installMonitor = require("../src/modules/message_monitor.js");
const { getProfile } = require("../src/modules/dragoncore/profiles.js");

function makeMsg(text) {
  return { toString: () => text };
}

function makeBotInstance(overrides = {}) {
  const bot = Object.assign(new EventEmitter(), {
    username: "TestBot",
    entity: { position: { x: 0, y: 64, z: 0 } },
    currentWindow: null,
    chats: [],
    chat(msg) {
      this.chats.push(msg);
    },
  });
  const ioEvents = [];
  const io = {
    to() { return io; },
    emit(event, payload) {
      ioEvents.push({ event, payload });
    },
  };
  const logs = [];
  const stepRuns = [];
  const inst = {
    config: {
      id: "bot-rp-1",
      username: "TestBot",
      host: "play.example.com",
      port: 25565,
      settings: {},
      ...(overrides.config || {}),
    },
    bot,
    io,
    _room: "user:undefined",
    hasWatchers: () => true,
    uiLog: (m) => logs.push(m),
    saveConfig: () => {},
    combatConfig: { enabled: false },
    cleanupHooks: [],
    timers: [],
    runSteps: (steps, name) => {
      stepRuns.push({ steps, name });
      return { success: true };
    },
    ...overrides,
  };
  return { bot, inst, ioEvents, logs, stepRuns };
}

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("schema：校验合法规则包，并拦截 ReDoS / 危险指令 / 原型污染键", () => {
  const valid = validateRulePack({
    id: "demo-rpg",
    name: "RPG 示例包",
    matchHost: ["*.example.com", "mc2.test:39993"],
    monitorRules: [
      { id: "loot", label: "掉落", pattern: "获得\\s*\\[(.+?)\\]\\s*x(\\d+)", keyGroup: 1, valueGroup: 2, numberMode: true, agg: "sum", persist: true },
    ],
    classify: {
      ruleId: "loot",
      buckets: [{ key: "drop", label: "掉落", when: { itemRegex: "宝石" } }],
    },
    logViews: [
      { id: "compact", label: "精简", include: ["^恭喜\\s*{username}\\s*"], rewrite: [{ match: "获得\\s*\\[(.+?)\\]", to: "[获]$1" }], dedupe: true },
    ],
    reactions: [
      { id: "rx1", label: "低蓝回复", enabled: true, cooldownSec: 15, trigger: { type: "chat_regex", pattern: "缺蓝" }, action: { type: "cmd", command: "/mp recover {username}" } },
    ],
    quickActions: [{ id: "qa1", label: "回城", kind: "cmd", command: "/spawn" }],
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.pack.classify.length, 1);
  assert.equal(valid.pack.monitorRules[0].persist, true);

  // ReDoS 拦截
  const badRe = validateRulePack({
    id: "bad-redos",
    name: "bad",
    monitorRules: [{ id: "r1", label: "bad", pattern: "(a+)+$", numberMode: false, agg: "count" }],
  });
  assert.equal(badRe.ok, false);
  assert.match(badRe.error, /回溯|嵌套/);

  // 危险命令拦截（含占位符绕过也拦截）
  const badCmd = validateRulePack({
    id: "bad-cmd",
    name: "bad",
    reactions: [{ id: "r", label: "op", enabled: true, trigger: { type: "chat_regex", pattern: "hi" }, action: { type: "cmd", command: "/op {username}" } }],
  });
  assert.equal(badCmd.ok, false);

  // 原型键拦截
  const protoRaw = JSON.parse('{"id":"p","name":"p","__proto__":{"polluted":true}}');
  const badProto = validateRulePack(protoRaw);
  assert.equal(badProto.ok, false);
});

test("matchRulePackHost：支持通配符主机与端口匹配", () => {
  assert.equal(matchRulePackHost(["*.example.com"], "play.example.com", 25565), true);
  assert.equal(matchRulePackHost(["*.example.com"], "other.org", 25565), false);
  assert.equal(matchRulePackHost(["play.example.com:39993"], "play.example.com", 39993), true);
  assert.equal(matchRulePackHost(["play.example.com:39993"], "play.example.com", 25565), false);
});

test("store + message_monitor：热加载、分桶估值、持久化恢复与 reactions 联动", async () => {
  // 写入目录规则包（rule-packs/dropin.json）
  const dropDir = path.join(tmpDir, "rule-packs");
  fs.mkdirSync(dropDir, { recursive: true });
  fs.writeFileSync(
    path.join(dropDir, "dropin.json"),
    JSON.stringify({
      id: "rpg-dropin",
      name: "通用 RPG 包",
      matchHost: ["play.example.com"],
      monitorRules: [
        { id: "rpg-loot", label: "掉落统计", enabled: true, pattern: "\\[系统\\]\\s*获得\\s*\\[(.+?)\\]\\s*x(\\d+)", keyGroup: 1, valueGroup: 2, numberMode: true, agg: "sum", persist: true },
      ],
      classify: [
        {
          ruleId: "rpg-loot",
          defaultBucket: "other",
          defaultLabel: "其他",
          escapeRegex: "跑了",
          buckets: [
            { key: "shop", label: "购买", when: { windowTitleRegex: "商店" } },
            { key: "rare", label: "稀有", when: { itemRegex: "龙晶" } },
          ],
        },
      ],
      pricing: {
        unit: "银币",
        ruleId: "rpg-loot",
        bucketKey: "rare",
        prices: { 龙晶: 200 },
        regexPrices: [{ pattern: "碎屑$", price: 10 }],
      },
      reactions: [
        { id: "need-supply", label: "补给", enabled: true, cooldownSec: 5, trigger: { type: "chat_regex", pattern: "体力耗尽" }, action: { type: "cmd", command: "/rest {username}" } },
        {
          id: "rare-every-2",
          label: "攒够2次清理",
          enabled: true,
          cooldownSec: 5,
          trigger: { type: "rule_hit", ruleId: "rpg-loot", everyCount: 2, bucketKey: "rare" },
          action: { type: "run_script", script: "自动清包" },
        },
        { id: "stop-combat", label: "停战", enabled: true, cooldownSec: 5, trigger: { type: "chat_regex", pattern: "暂停战斗" }, action: { type: "toggle_module", module: "combat", active: false } },
      ],
      scripts: [{ name: "自动清包", steps: [{ do: "cmd", cmd: "/clearbag" }] }],
      quickActions: [{ id: "qa-home", label: "回家", kind: "cmd", command: "/home" }],
      modMenu: {
        vexVersion: "2.6.10",
        keys: ["T", "G"],
        menuTitles: { "[gui]main.png": "主面板" },
        textureLabels: { "btn.png": "每日礼包" },
      },
    }),
  );

  const list = store.reloadRulePacks();
  assert.equal(list.length, 1);
  assert.equal(list[0].source, "file");

  const { bot, inst, stepRuns } = makeBotInstance({ combatConfig: { enabled: true } });
  installMonitor(inst);

  // 1. modMenu 注入到 DragonCore/VexView profile
  const profile = getProfile(inst.config);
  assert.ok(profile);
  assert.equal(profile.id, "rulepack:rpg-dropin");
  assert.equal(profile.vexVersion, "2.6.10");
  assert.equal(profile.textureLabels["btn.png"], "每日礼包");

  // 2. 分桶 + 估值 + everyCount 联动脚本
  bot.emit("message", makeMsg("§a[系统] 获得 [龙晶] x3"));
  bot.emit("message", makeMsg("§a[系统] 获得 [龙晶] x2"));
  assert.equal(stepRuns.length, 1);
  assert.equal(stepRuns[0].name, "自动清包");

  // 商店窗口下归入 shop 桶（不计入 rare 估值）
  bot.currentWindow = { title: "NPC商店" };
  bot.emit("message", makeMsg("§a[系统] 获得 [碎屑] x10"));
  bot.currentWindow = null;
  bot.emit("message", makeMsg("逃走提示：怪跑了"));

  const mon = inst.getMonitor();
  const st = mon.stats["rpg-loot"];
  assert.equal(st.total, 15);
  assert.ok(st.packBuckets);
  assert.equal(st.packBuckets.unit, "银币");
  assert.equal(st.packBuckets.totalValue, 1000); // 仅 rare 桶 5 个 龙晶 × 200
  assert.equal(st.packBuckets.escapes, 1);
  assert.equal(st.packBuckets.buckets.find((b) => b.key === "rare").total, 5);
  assert.equal(st.packBuckets.buckets.find((b) => b.key === "shop").total, 10);

  // 3. chat_regex -> cmd 含冷却，toggle_module 生效
  bot.emit("message", makeMsg("提示：体力耗尽"));
  bot.emit("message", makeMsg("提示：体力耗尽")); // 5s 冷却内不重复发
  assert.deepEqual(bot.chats, ["/rest TestBot"]);

  bot.emit("message", makeMsg("暂停战斗"));
  assert.equal(inst.combatConfig.enabled, false);

  // 3.5 quickActions 快捷指令可执行
  const qaRes = await inst.runRulePackAction("rpg-dropin", "qa-home");
  assert.equal(qaRes.ok, true);
  assert.ok(bot.chats.includes("/home"));

  // 4. 手动 setMonitorRules 不把 sourcePackId 规则写入 config.settings.monitorRules
  inst.setMonitorRules([
    ...mon.rules,
    { id: "manual-1", label: "手动", enabled: true, pattern: "金币 (\\d+)", valueGroup: 1, numberMode: true, agg: "sum" },
  ]);
  assert.equal(inst.config.settings.monitorRules.length, 1);
  assert.equal(inst.config.settings.monitorRules[0].id, "manual-1");

  // 5. 关闭清理会持久化 stats；模拟重启（新建实例）自动恢复累计统计
  for (const fn of inst.cleanupHooks) fn();

  const { inst: instRestart } = makeBotInstance({
    config: { id: "bot-rp-1", username: "TestBot", host: "play.example.com", port: 25565 },
  });
  installMonitor(instRestart);
  const restored = instRestart.getMonitor().stats["rpg-loot"];
  assert.equal(restored.total, 15);
  assert.equal(restored.packBuckets.totalValue, 1000);
  for (const fn of instRestart.cleanupHooks) fn();

  // 6. UI 导入覆盖同 id 文件，删除后回退回文件版本；disabledRulePackIds 生效
  const uiSaved = store.saveRulePack({
    id: "rpg-dropin",
    name: "UI 覆盖版",
    matchHost: ["play.example.com"],
    monitorRules: [{ id: "rpg-loot", label: "自定义掉落", pattern: "x(\\d+)", numberMode: true, agg: "sum" }],
  });
  assert.equal(uiSaved.source, "ui");
  assert.equal(store.getRulePack("rpg-dropin").name, "UI 覆盖版");
  assert.equal(store.deleteRulePack("rpg-dropin"), true);
  assert.equal(store.getRulePack("rpg-dropin").name, "通用 RPG 包");

  const disabledActive = store.resolveRulePacksForBot({
    host: "play.example.com",
    port: 25565,
    settings: { disabledRulePackIds: ["rpg-dropin"] },
  });
  assert.equal(disabledActive.length, 0);
});
