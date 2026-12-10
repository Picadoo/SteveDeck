"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const { validateAuthCommandTemplate } = require("../src/utils/chatSafety");
const {
  isAllowedSkinUrl,
  isPrivateOrReservedIp,
  signSkinToken,
  verifySkinToken,
  hasPngHeader,
} = require("../dist/viewer/skinSafety");
const { normalizeYawDelta } = require("../src/utils/lightWalk");
const { matchRulePackHost, validateRulePack } = require("../src/rulePacks/schema");
const { SessionLogTracker } = require("../dist/utils/sessionLog");
const { sanitizeSavedLocations } = require("../dist/botManager");
const { createRulePackRuntime } = require("../src/rulePacks/runtime");

test("P0-02 validateAuthCommandTemplate：拒绝非斜杠与聊天广播命令，合法模板放行", () => {
  assert.equal(validateAuthCommandTemplate("").ok, true);
  assert.equal(validateAuthCommandTemplate("login {password}").ok, false);
  assert.equal(validateAuthCommandTemplate("/say {password}").ok, false);
  assert.equal(validateAuthCommandTemplate("/msg admin {password}").ok, false);
  assert.equal(validateAuthCommandTemplate("/minecraft:tell foo {password}").ok, false);
  assert.equal(validateAuthCommandTemplate("/login {password}\n/op me").ok, false);
  assert.equal(validateAuthCommandTemplate("/op {username}").ok, false);

  const ok1 = validateAuthCommandTemplate("  /l {password}  ");
  assert.equal(ok1.ok, true);
  assert.equal(ok1.template, "/l {password}");
  assert.equal(validateAuthCommandTemplate("/register {password} {password}").ok, true);
});

test("P0-06 skinSafety：白名单主机、内网 IP 拦截、HMAC 签名及 PNG 头校验", () => {
  assert.ok(isAllowedSkinUrl("https://textures.minecraft.net/texture/abc"));
  assert.ok(isAllowedSkinUrl("https://crafatar.com/skins/uuid"));
  assert.equal(isAllowedSkinUrl("http://127.0.0.1:8080/skin.png"), null);
  assert.equal(isAllowedSkinUrl("http://169.254.169.254/latest/meta-data"), null);
  assert.equal(isAllowedSkinUrl("https://evil.example.com/skin.png"), null);
  assert.equal(isAllowedSkinUrl("https://textures.minecraft.net:8443/skin.png"), null);

  assert.equal(isPrivateOrReservedIp("127.0.0.1"), true);
  assert.equal(isPrivateOrReservedIp("10.0.0.5"), true);
  assert.equal(isPrivateOrReservedIp("172.16.1.1"), true);
  assert.equal(isPrivateOrReservedIp("192.168.1.10"), true);
  assert.equal(isPrivateOrReservedIp("169.254.169.254"), true);
  assert.equal(isPrivateOrReservedIp("::1"), true);
  assert.equal(isPrivateOrReservedIp("::ffff:127.0.0.1"), true);
  assert.equal(isPrivateOrReservedIp("1.1.1.1"), false);

  const eq = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const secret = "test-secret";
  const sig = signSkinToken("bot-1", secret, Date.now() + 60_000);
  assert.equal(verifySkinToken("bot-1", sig, secret, eq), true);
  assert.equal(verifySkinToken("bot-2", sig, secret, eq), false);
  const expired = signSkinToken("bot-1", secret, Date.now() - 1000);
  assert.equal(verifySkinToken("bot-1", expired, secret, eq), false);

  assert.equal(hasPngHeader(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])), true);
  assert.equal(hasPngHeader(Buffer.from("<html>not png</html>")), false);
});

test("P0-07 normalizeYawDelta：超大数值与 NaN 常数时间返回，不死循环", () => {
  assert.equal(normalizeYawDelta(Number.NaN, 0), 0);
  assert.equal(normalizeYawDelta(1e20, 0), normalizeYawDelta(1e20, 0));
  const d = normalizeYawDelta(1e12, -1e12);
  assert.ok(Number.isFinite(d) && d >= -Math.PI - 1e-9 && d <= Math.PI + 1e-9);
});

test("P0-08 matchRulePackHost 线性通配符与原型污染 key 拒绝", () => {
  assert.equal(matchRulePackHost(["*a*a*a*a*a*a*b"], "aaaaaaaaaaaaaaaaaaaaaaaaac", 25565), false);
  assert.equal(matchRulePackHost(["*.example.com:25577"], "play.example.com", 25577), true);
  assert.equal(matchRulePackHost(["*.example.com"], "play.example.com", 25565), true);

  const bad1 = validateRulePack({ id: "toString", name: "bad" });
  assert.equal(bad1.ok, false);
  const bad2 = validateRulePack({
    id: "valid-pack",
    name: "Valid",
    monitorRules: [{ id: "valueOf", label: "x", pattern: "(\\d+)", agg: "sum", enabled: true }],
  });
  assert.equal(bad2.ok, false);
});

test("P1-09 events.onEnd：先 cleanup 并调度重连，再发送权威 status", () => {
  const { mixin } = require("../src/instance/events");
  const eventsOrder = [];
  const bot = new (require("events").EventEmitter)();
  const inst = {
    bot,
    _epoch: 1,
    config: { username: "B", ownerId: "o", settings: {} },
    _room: "r",
    io: {
      to: () => inst.io,
      emit: (ev) => {
        if (ev === "status") {
          eventsOrder.push({ ev, botWasNull: inst.bot === null, attempts: inst.reconnectAttempts });
        }
      },
    },
    reconnectAttempts: 0,
    uiLog: () => {},
    cleanup() {
      inst.bot = null;
      eventsOrder.push({ ev: "cleanup" });
    },
    handleReconnect() {
      inst.reconnectAttempts = 1;
      eventsOrder.push({ ev: "reconnect" });
    },
  };
  mixin.setupEvents.call(inst);
  bot.emit("end");

  assert.equal(eventsOrder[0].ev, "cleanup");
  assert.equal(eventsOrder[1].ev, "reconnect");
  assert.equal(eventsOrder[2].ev, "status");
  assert.equal(eventsOrder[2].botWasNull, true);
  assert.equal(eventsOrder[2].attempts, 1);
});

test("P1-18 gotoWithTimeout：超时后仅清除自身目标，不误删新寻路目标", async () => {
  const gotoWithTimeout = require("../src/utils/gotoWithTimeout");
  const goal1 = { id: "old" };
  const goal2 = { id: "new" };
  let currentGoal = goal1;
  const bot = {
    pathfinder: {
      get goal() {
        return currentGoal;
      },
      setGoal(g) {
        currentGoal = g;
      },
      goto() {
        return new Promise(() => {
          currentGoal = goal2; // 模拟中途新目标接管
        });
      },
    },
  };
  await assert.rejects(() => gotoWithTimeout(bot, goal1, 20, { forcePathfinder: true }), /超时/);
  assert.equal(currentGoal, goal2, "不应清除已经被新任务替换的目标");
});

test("P1-19 lightWalk：cancel 后异步收尾不再清零新手动按键", async () => {
  const { walkToGoal } = require("../src/utils/lightWalk");
  const controls = { forward: false, back: false, left: false, right: false, jump: false, sprint: false, sneak: false };
  const bot = {
    entity: { position: { x: 0.5, y: 64, z: 0.5 }, yaw: 0 },
    blockAt(p) {
      return Math.floor(p.y) <= 63 ? { name: "stone", boundingBox: "block", shapes: [[0, 0, 0, 1, 1, 1]] } : { name: "air", boundingBox: "empty", shapes: [] };
    },
    setControlState(k, v) {
      controls[k] = v;
    },
    look: async () => {},
  };
  const botInstance = {};
  const walkPromise = walkToGoal(bot, { type: "block", x: 20, y: 64, z: 0 }, { timeoutMs: 3000, botInstance });
  await new Promise((r) => setTimeout(r, 40));
  // 模拟用户手动抢占：cancel 并立即设置手动前进键
  botInstance._activeLightWalk.cancel();
  bot.setControlState("forward", true);
  const res = await walkPromise;
  assert.equal(res.ok, false);
  assert.equal(res.reason, "cancelled");
  assert.equal(controls.forward, true, "异步收尾不得覆盖取消后新设置的手动控制键");
});

test("P1-22 rulePacks/runtime：close 后无法再通过 reload/syncTimers 复活定时器", () => {
  const bot = new (require("events").EventEmitter)();
  bot.entity = { position: { x: 0, y: 64, z: 0 } };
  const botInstance = {
    bot,
    config: { id: "b-closed", username: "u", host: "h", port: 25565, settings: {} },
    uiLog: () => {},
  };
  const rt = createRulePackRuntime(botInstance, {});
  rt.close();
  const res = rt.reload();
  assert.deepEqual(res.activePacks, []);
  assert.deepEqual(res.packRules, []);
});

test("P1-23 custom_js：正常结束并在 finally 自动清理定时期与监听", async () => {
  const attachCustomJs = require("../src/modules/custom_js");
  const prevAllow = process.env.ENGINE_ALLOW_JS;
  process.env.ENGINE_ALLOW_JS = "1";
  try {
    const bot = new (require("events").EventEmitter)();
    bot.entity = { position: { x: 0, y: 64, z: 0 } };
    const botInstance = { bot, cleanupHooks: [], uiLog: () => {} };
    attachCustomJs(botInstance);

    let fired = 0;
    const res = botInstance.runCustomJs(
      "leak-test",
      "api.on('customEv', () => {}); api.setInterval(() => { globalThis.__cjsTest?.(); }, 15);",
    );
    assert.equal(res.ok, true);
    globalThis.__cjsTest = () => {
      fired++;
    };
    await new Promise((r) => setTimeout(r, 80));
    delete globalThis.__cjsTest;
    assert.equal(fired, 0, "主体函数完成后 interval 应已随 finally 清理");
    assert.equal(bot.listenerCount("customEv"), 0, "主体函数完成后 listener 应已随 finally 清理");
  } finally {
    if (prevAllow === undefined) delete process.env.ENGINE_ALLOW_JS;
    else process.env.ENGINE_ALLOW_JS = prevAllow;
  }
});

test("P1-24 SessionLogTracker：touchOnline 心跳优先于全局 updatedAt 恢复长时间会话", () => {
  const t0 = 1_700_000_000_000;
  const tracker1 = new SessionLogTracker({ now: () => t0 });
  tracker1.recordOnline("b1", t0, "mc.example.com");
  const t12h = t0 + 12 * 3600 * 1000;
  tracker1.touchOnline(["b1"], t12h);
  const snap = tracker1.snapshotForDisk(t12h);
  // 模拟全局 updatedAt 落后，仍优先采用 bot 的 lastSeenAt
  snap.updatedAt = t0 + 2000;

  const tracker2 = new SessionLogTracker({ now: () => t12h + 60_000, initial: snap });
  const list = tracker2.getSessions("b1");
  assert.equal(list.length, 1);
  assert.equal(list[0].durationSec, 12 * 3600);
  assert.equal(list[0].recovered, true);
});

test("P1-26 sanitizeSavedLocations：丢弃 null / 非有限坐标项，合法项保留", () => {
  const cleaned = sanitizeSavedLocations([
    null,
    "bad",
    { id: "1", name: "nan", x: NaN, y: 64, z: 0 },
    { id: "", name: "emptyId", x: 1, y: 64, z: 2 },
    { id: "ok1", name: "主城", x: 10, y: 65, z: -20, command: "/spawn", steps: [null, { do: "wait", ms: 500 }] },
  ]);
  assert.equal(cleaned.length, 1);
  assert.equal(cleaned[0].id, "ok1");
  assert.equal(cleaned[0].steps.length, 1);
});

test("P3-40 logger：日期变更清空 _bytesSinceSizeCheck 防止 Map 键无限积累", () => {
  const logger = require("../src/utils/logger");
  logger._bytesSinceSizeCheck.set(path.join(os.tmpdir(), "old-day.log"), 123);
  logger._cachedDateDay = -999;
  logger._todayStr();
  assert.equal(logger._bytesSinceSizeCheck.size, 0);
});

test("P0-01 scriptHandlers：拒绝无有效执行步骤的无限循环脚本保存", () => {
  const prevDir = process.env.MCBOT_DATA_DIR;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdeck-b1-"));
  process.env.MCBOT_DATA_DIR = tmpDir;
  try {
    const { registerScriptHandlers } = require("../dist/api/scriptHandlers");
    const handlers = {};
    const fakeSocket = {
      on(ev, fn) {
        handlers[ev] = fn;
      },
    };
    registerScriptHandlers(fakeSocket);
    let ackPayload;
    handlers["script:save"](
      {
        script: {
          name: "empty-loop",
          loop: true,
          steps: [{ do: "note", text: "only note" }, { do: "wait", ms: 100, disabled: true }],
        },
      },
      (res) => {
        ackPayload = res;
      },
    );
    assert.equal(ackPayload.ok, false);
    assert.match(ackPayload.error, /有效步骤/);
  } finally {
    if (prevDir === undefined) delete process.env.MCBOT_DATA_DIR;
    else process.env.MCBOT_DATA_DIR = prevDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
